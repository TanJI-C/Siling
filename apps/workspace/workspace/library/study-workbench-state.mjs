/**
 * Pure state helpers for Siling's three-pane Study Workbench (媒体页 | 笔记页 | 会话窗).
 * Keeps tab arrays bounded, session-per-note mappings isolated (User decision: open
 * a dedicated new session for notes instead of carrying over clip sessions), and
 * persistence resilient to restricted/corrupt sessionStorage.
 */

export const MAX_MEDIA_TABS = 14
export const MAX_NOTE_TABS = 14
export const MAX_NOTE_SESSIONS = 48
export const STUDY_STORAGE_KEY = 'siling.study.workbench.v1'
export const NOTE_SESSIONS_KEY = 'siling.study.noteSessions.v1'
export const STUDY_SPLIT_KEY = 'siling.study.splitPct'

export function clampSplitPct(value, fallback = 50) {
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(74, Math.max(26, Math.round(n * 10) / 10))
}

export function mediaTabIdForPaper(paperId) {
  return `paper:${paperId}`
}

export function mediaTabIdForWeb(url) {
  const normalized = String(url || '').trim()
  return `web:${normalized}`
}

export function noteTabId(space, docId) {
  return docId ? `note:${space}:${docId}` : `space:${space}`
}

export function noteSessionMapKey(space, docId) {
  return `${space || 'notes'}::${docId || '__default__'}`
}

export function makeNoteSessionId(space = 'notes', uuidFn = () => crypto.randomUUID()) {
  const prefix = space === 'journal' ? 'siling-journal-' : 'siling-notes-'
  return prefix + uuidFn()
}

export function upsertTab(tabs = [], tab, max = MAX_MEDIA_TABS) {
  if (!tab?.id) return tabs
  const idx = tabs.findIndex((t) => t.id === tab.id)
  if (idx >= 0) {
    const next = tabs.slice()
    next[idx] = { ...next[idx], ...tab }
    return next
  }
  const next = [...tabs, tab]
  if (next.length > max) {
    return next.slice(next.length - max)
  }
  return next
}

export function closeTabAndPickNext(tabs = [], activeId = '', closeId = '') {
  const idx = tabs.findIndex((t) => t.id === closeId)
  if (idx < 0) return { tabs, activeId }
  const nextTabs = tabs.filter((t) => t.id !== closeId)
  if (activeId !== closeId) return { tabs: nextTabs, activeId }
  if (!nextTabs.length) return { tabs: [], activeId: '' }
  const fallbackIdx = Math.min(idx, nextTabs.length - 1)
  return { tabs: nextTabs, activeId: nextTabs[fallbackIdx].id }
}

export function readNoteSessions(storage = globalThis.sessionStorage) {
  try {
    const raw = storage?.getItem(NOTE_SESSIONS_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const entries = Object.entries(parsed).filter(
      ([k, v]) =>
        typeof k === 'string' &&
        typeof v === 'string' &&
        /^siling-(?:notes|journal)-[a-f0-9-]{36}$/.test(v),
    )
    return Object.fromEntries(entries.slice(-MAX_NOTE_SESSIONS))
  } catch {
    return {}
  }
}

export function writeNoteSessions(map, storage = globalThis.sessionStorage) {
  try {
    const entries = Object.entries(map || {}).slice(-MAX_NOTE_SESSIONS)
    const bounded = Object.fromEntries(entries)
    storage?.setItem(NOTE_SESSIONS_KEY, JSON.stringify(bounded))
    return bounded
  } catch {
    return map || {}
  }
}

export function ensureNoteSession(
  map,
  space,
  docId,
  { forceNew = false, uuidFn } = {},
) {
  const key = noteSessionMapKey(space, docId)
  const validPrefix = space === 'journal' ? 'siling-journal-' : 'siling-notes-'
  const existing = map?.[key]
  if (
    !forceNew &&
    typeof existing === 'string' &&
    existing.startsWith(validPrefix) &&
    /^siling-(?:notes|journal)-[a-f0-9-]{36}$/.test(existing)
  ) {
    return { sessionId: existing, created: false, map }
  }
  const sessionId = makeNoteSessionId(space, uuidFn)
  const nextEntries = Object.entries({ ...(map || {}), [key]: sessionId }).filter(([k]) => k !== key)
  nextEntries.push([key, sessionId])
  const bounded = Object.fromEntries(nextEntries.slice(-MAX_NOTE_SESSIONS))
  return { sessionId, created: true, map: bounded }
}

export function readStudyState(storage = globalThis.sessionStorage) {
  try {
    const raw = storage?.getItem(STUDY_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    if (!parsed || typeof parsed !== 'object') return null
    return {
      mediaTabs: Array.isArray(parsed.mediaTabs) ? parsed.mediaTabs.slice(-MAX_MEDIA_TABS) : [],
      activeMediaId: typeof parsed.activeMediaId === 'string' ? parsed.activeMediaId : '',
      noteTabs: Array.isArray(parsed.noteTabs) ? parsed.noteTabs.slice(-MAX_NOTE_TABS) : [],
      activeNoteId: typeof parsed.activeNoteId === 'string' ? parsed.activeNoteId : '',
      notePaneOpen: typeof parsed.notePaneOpen === 'boolean' ? parsed.notePaneOpen : true,
      chatFocus: parsed.chatFocus === 'note' ? 'note' : 'media',
    }
  } catch {
    return null
  }
}

export function writeStudyState(state, storage = globalThis.sessionStorage) {
  try {
    storage?.setItem(
      STUDY_STORAGE_KEY,
      JSON.stringify({
        mediaTabs: (state.mediaTabs || []).slice(-MAX_MEDIA_TABS),
        activeMediaId: state.activeMediaId || '',
        noteTabs: (state.noteTabs || []).slice(-MAX_NOTE_TABS),
        activeNoteId: state.activeNoteId || '',
        notePaneOpen: Boolean(state.notePaneOpen),
        chatFocus: state.chatFocus === 'note' ? 'note' : 'media',
      }),
    )
  } catch {
    // ignore storage quota errors
  }
}

export function sanitizeWebUrl(raw) {
  const value = String(raw || '').trim()
  if (!value) return ''
  const withScheme = /^https?:\/\//i.test(value) ? value : 'https://' + value
  try {
    const url = new URL(withScheme)
    if (!['https:', 'http:'].includes(url.protocol)) return ''
    return url.href
  } catch {
    return ''
  }
}

export function labelForWebUrl(raw) {
  try {
    const url = new URL(raw)
    const host = url.hostname.replace(/^www\./, '')
    const pathTail = url.pathname.split('/').filter(Boolean).at(-1) || ''
    return pathTail ? `${host}/${pathTail.slice(0, 16)}` : host
  } catch {
    return '网页'
  }
}
