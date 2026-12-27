/**
 * Timeline Text Selection Floating Toolbar (`Quote ⌘L` | `Side Question ⌘E`)
 * and Main-Chat-Parity Read-Only Side Conversation Window (`UawSideQuestionPanel`).
 *
 * - In `UnifiedAgentWorkspace`, `UawSideQuestionPanel` renders docked inside
 *   the Right Inspector's `追问` tab (`variant="docked"`), matching the Main
 *   Conversation Window's exact reading surface, message bubbles, elevated
 *   Composer Card, `@` workspace file autocomplete, image/file uploads,
 *   Runtime switcher, `ModelEffortPicker`, and 1-click subtopic promotion.
 * - In compact embedded `AgentChatWindowPlugin`, it falls back to an inline
 *   overlay (`variant="floating"` with `compact={true}`).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { createImeCompositionTracker, isImeComposingEvent } from '../shared/ime-guard.mjs'
import { formatDuration, subscribeUawStream, uawRpc, uawUploadFile } from './uaw-api.mjs'
import { formatFileSize, validateFilesForUpload } from './uaw-file-drop.mjs'
import { UawImageLightbox } from './uaw-image-lightbox.jsx'
import { resolveRenderableImageSrc } from './uaw-image-preview.mjs'
import { useUawFileLinkContextMenu } from './uaw-file-link-menu.jsx'
import { UawMarkdown } from './uaw-markdown.jsx'
import { ModelEffortPicker } from './uaw-model-effort.jsx'
import {
  ArrowUpIcon,
  AtSignIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  CornerDownRightIcon,
  FileCodeIcon,
  PaperclipIcon,
  PlusIcon,
  QuoteIcon,
  RuntimeMark,
  SideQuestionIcon,
  SparklesIcon,
  StopSquareIcon,
} from './uaw-icons.jsx'

const IS_MAC =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')

const MOD_KEY_LABEL = IS_MAC ? '⌘' : 'Ctrl+'

const EXCLUDED_SELECTION_SELECTOR =
  'input, textarea, [contenteditable="true"], .uaw-msg-edit-card, .uaw-msg-actions, .uaw-sq-panel, .uaw-sel-toolbar'

function isEditableElement(el) {
  if (!el || el.nodeType !== 1) return false
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.isContentEditable) return true
  return false
}

function closestElement(node, selector) {
  if (!node) return null
  const el = node.nodeType === 1 ? node : node.parentElement
  return el?.closest ? el.closest(selector) : null
}

function readTimelineSelection(containerEl) {
  if (!containerEl || typeof window === 'undefined' || typeof window.getSelection !== 'function') {
    return null
  }
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null

  const text = String(sel.toString() || '').replace(/\r\n?/g, '\n').trim()
  if (!text) return null

  const anchorNode = sel.anchorNode
  const focusNode = sel.focusNode
  if (!anchorNode || !focusNode) return null
  if (!containerEl.contains(anchorNode) || !containerEl.contains(focusNode)) return null
  if (
    closestElement(anchorNode, EXCLUDED_SELECTION_SELECTOR) ||
    closestElement(focusNode, EXCLUDED_SELECTION_SELECTOR)
  ) {
    return null
  }

  let range
  try {
    range = sel.getRangeAt(0)
  } catch {
    return null
  }
  if (!range || range.collapsed) return null

  let targetRect = null
  try {
    const rects = Array.from(range.getClientRects ? range.getClientRects() : []).filter(
      (r) => r && (r.width > 0 || r.height > 0),
    )
    if (rects.length > 0) {
      targetRect = rects[rects.length - 1]
    }
  } catch {
    // Ignore
  }
  if (!targetRect) {
    const fallback = range.getBoundingClientRect?.()
    if (!fallback || (fallback.width === 0 && fallback.height === 0)) return null
    targetRect = fallback
  }

  const box = containerEl.getBoundingClientRect()
  if (targetRect.bottom < box.top - 4 || targetRect.top > box.bottom + 4) {
    return null
  }

  const ancestor = range.commonAncestorContainer
  const turnEl = closestElement(ancestor, '[data-uaw-turn-id]')
  const turnId = turnEl?.getAttribute?.('data-uaw-turn-id') || ''
  const source = closestElement(ancestor, '.uaw-msg-assistant')
    ? 'assistant'
    : closestElement(ancestor, '.uaw-msg-user')
      ? 'user'
      : 'timeline'

  return {
    text,
    turnId,
    source,
    rect: {
      top: targetRect.top,
      bottom: targetRect.bottom,
      left: targetRect.left,
      right: targetRect.right,
      width: targetRect.width,
      height: targetRect.height,
    },
  }
}

function clearBrowserSelection() {
  try {
    window.getSelection()?.removeAllRanges?.()
  } catch {
    // Ignore
  }
}

export function UawSelectionToolbar({
  containerRef,
  canQuote = true,
  canSideQuestion = true,
  onQuote,
  onSideQuestion,
}) {
  const [selectionInfo, setSelectionInfo] = useState(null)
  const rafRef = useRef(0)
  const toolbarRef = useRef(null)
  const selectionRef = useRef(null)
  const rightClickActiveRef = useRef(false)
  selectionRef.current = selectionInfo

  const showQuote = Boolean(canQuote && onQuote)
  const showSideQuestion = Boolean(canSideQuestion && onSideQuestion)
  const enabled = showQuote || showSideQuestion

  const isContextMenuOpen = () =>
    typeof document !== 'undefined' && Boolean(document.querySelector('[data-uaw-context-menu]'))

  const cancelPendingRefresh = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
    }
  }, [])

  const refreshSelection = useCallback(() => {
    if (!enabled || rightClickActiveRef.current || isContextMenuOpen()) {
      setSelectionInfo(null)
      return
    }
    const next = readTimelineSelection(containerRef?.current)
    setSelectionInfo(next)
  }, [containerRef, enabled])

  const scheduleRefresh = useCallback(() => {
    if (rightClickActiveRef.current || isContextMenuOpen()) {
      cancelPendingRefresh()
      setSelectionInfo(null)
      return
    }
    cancelPendingRefresh()
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0
      refreshSelection()
    })
  }, [cancelPendingRefresh, refreshSelection])

  const triggerQuote = useCallback(
    (info) => {
      const current = info || readTimelineSelection(containerRef?.current) || selectionRef.current
      if (!current?.text || !onQuote) return false
      onQuote({
        text: current.text,
        turnId: current.turnId || '',
        source: current.source || 'timeline',
      })
      clearBrowserSelection()
      setSelectionInfo(null)
      return true
    },
    [containerRef, onQuote],
  )

  const triggerSideQuestion = useCallback(
    (info) => {
      const current = info || readTimelineSelection(containerRef?.current) || selectionRef.current
      if (!current?.text || !onSideQuestion) return false
      onSideQuestion({
        text: current.text,
        turnId: current.turnId || '',
        source: current.source || 'timeline',
      })
      clearBrowserSelection()
      setSelectionInfo(null)
      return true
    },
    [containerRef, onSideQuestion],
  )

  useEffect(() => {
    if (!enabled) {
      setSelectionInfo(null)
      return undefined
    }
    const el = containerRef?.current

    const dismissForContextMenu = () => {
      rightClickActiveRef.current = true
      cancelPendingRefresh()
      setSelectionInfo(null)
    }
    const onSelectionChange = () => scheduleRefresh()
    const onMouseUp = (e) => {
      if (e.button !== 0 || (IS_MAC && e.ctrlKey) || rightClickActiveRef.current || isContextMenuOpen()) {
        return
      }
      scheduleRefresh()
    }
    const onKeyUp = (e) => {
      if (e.key === 'Shift' || e.key.startsWith('Arrow')) {
        rightClickActiveRef.current = false
        scheduleRefresh()
      }
    }
    const onMouseDown = (e) => {
      if (toolbarRef.current && toolbarRef.current.contains(e.target)) return
      if (e.button === 2 || (IS_MAC && e.button === 0 && e.ctrlKey)) {
        dismissForContextMenu()
        return
      }
      if (closestElement(e.target, '[data-uaw-context-menu]') || isContextMenuOpen()) {
        cancelPendingRefresh()
        if (selectionRef.current) setSelectionInfo(null)
        return
      }
      rightClickActiveRef.current = false
      if (selectionRef.current && !el?.contains(e.target)) {
        setSelectionInfo(null)
      }
    }
    const onContextMenu = () => {
      dismissForContextMenu()
    }
    const onScroll = () => {
      if (selectionRef.current) scheduleRefresh()
    }
    const onResize = () => {
      if (selectionRef.current) scheduleRefresh()
    }
    const onKeyDown = (e) => {
      if (isImeComposingEvent(e)) return
      if (isContextMenuOpen()) return
      if (e.key === 'Escape' && selectionRef.current) {
        setSelectionInfo(null)
        return
      }
      if (isEditableElement(document.activeElement)) return
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
      if (!mod || e.altKey || e.shiftKey) return
      const k = String(e.key || '').toLowerCase()
      if (k === 'l' && showQuote) {
        const cur = readTimelineSelection(containerRef?.current)
        if (cur?.text) {
          e.preventDefault()
          e.stopPropagation()
          triggerQuote(cur)
        }
      } else if (k === 'e' && showSideQuestion) {
        const cur = readTimelineSelection(containerRef?.current)
        if (cur?.text) {
          e.preventDefault()
          e.stopPropagation()
          triggerSideQuestion(cur)
        }
      }
    }

    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('mousedown', onMouseDown, true)
    document.addEventListener('contextmenu', onContextMenu, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onResize)
    if (el) {
      el.addEventListener('mouseup', onMouseUp)
      el.addEventListener('keyup', onKeyUp)
      el.addEventListener('scroll', onScroll, { passive: true })
    }
    return () => {
      cancelPendingRefresh()
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('mousedown', onMouseDown, true)
      document.removeEventListener('contextmenu', onContextMenu, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onResize)
      if (el) {
        el.removeEventListener('mouseup', onMouseUp)
        el.removeEventListener('keyup', onKeyUp)
        el.removeEventListener('scroll', onScroll)
      }
    }
  }, [cancelPendingRefresh, containerRef, enabled, scheduleRefresh, showQuote, showSideQuestion, triggerQuote, triggerSideQuestion])

  if (!enabled || !selectionInfo || typeof document === 'undefined') return null

  const estWidth = showQuote && showSideQuestion ? 274 : 154
  const pillHeight = 36
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800

  const preferredLeft = Math.max(selectionInfo.rect.left, selectionInfo.rect.right - estWidth * 0.65)
  const left = Math.max(12, Math.min(vw - estWidth - 12, preferredLeft))
  const placeAbove = selectionInfo.rect.bottom + pillHeight + 14 > vh && selectionInfo.rect.top - pillHeight - 14 > 48
  const top = placeAbove
    ? Math.max(12, selectionInfo.rect.top - pillHeight - 8)
    : Math.min(vh - pillHeight - 12, selectionInfo.rect.bottom + 8)

  return createPortal(
    <div
      ref={toolbarRef}
      className="uaw-sel-toolbar"
      role="toolbar"
      aria-label="选中文本快捷操作"
      data-uaw-selection-toolbar=""
      style={{ top: `${Math.round(top)}px`, left: `${Math.round(left)}px` }}
      onMouseDown={(e) => {
        e.preventDefault()
      }}
    >
      {showQuote && (
        <button
          type="button"
          className="uaw-sel-btn"
          data-uaw-sel-action="quote"
          title={`引用选中内容到输入框 (${MOD_KEY_LABEL}L)`}
          onClick={() => triggerQuote(selectionInfo)}
        >
          <span>Quote</span>
          <kbd className="uaw-sel-kbd">{MOD_KEY_LABEL}L</kbd>
        </button>
      )}
      {showQuote && showSideQuestion && <span className="uaw-sel-sep" aria-hidden="true" />}
      {showSideQuestion && (
        <button
          type="button"
          className="uaw-sel-btn"
          data-uaw-sel-action="side-question"
          title={`打开不污染主对话的侧边追问 (${MOD_KEY_LABEL}E)`}
          onClick={() => triggerSideQuestion(selectionInfo)}
        >
          <span>Side Question</span>
          <kbd className="uaw-sel-kbd">{MOD_KEY_LABEL}E</kbd>
        </button>
      )}
    </div>,
    document.body,
  )
}

async function copyText(text) {
  const value = String(text ?? '')
  if (!value) return false
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value)
      return true
    } catch {
      // Fallback below
    }
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = value
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

function extractAtReferences(text = '') {
  const refs = []
  const seen = new Set()
  const re = /(?:^|\s)@([^\s@]+)/g
  let m
  while ((m = re.exec(String(text || ''))) !== null) {
    const p = String(m[1] || '').trim()
    if (p && !seen.has(p)) {
      seen.add(p)
      refs.push({ path: p })
    }
  }
  return refs
}

function detectAtQuery(value = '', caret = null) {
  const pos = typeof caret === 'number' ? caret : value.length
  const before = value.slice(0, pos)
  const match = before.match(/(?:^|\s)@([^\s@]*)$/)
  if (!match) return null
  return {
    query: match[1] || '',
    start: pos - match[1].length - 1,
    end: pos,
  }
}

function buildPromotionSummary(messages = [], quote = '') {
  const lines = []
  if (quote) {
    lines.push(`引用上下文：\n> ${quote.slice(0, 600)}`)
  }
  const cleanMsgs = messages.filter((m) => !m.error && String(m.text || '').trim())
  const recent = cleanMsgs.slice(-6)
  if (recent.length > 0) {
    lines.push('基于以下侧边讨论继续推进与落地实现：')
    for (const m of recent) {
      const role = m.role === 'user' ? '用户' : '分析结论'
      lines.push(`- ${role}：${String(m.text).trim().slice(0, 900)}`)
    }
  }
  const firstUser = cleanMsgs.find((m) => m.role === 'user')?.text || ''
  return {
    title: firstUser ? firstUser.slice(0, 42) : '侧边讨论延续任务',
    prompt: lines.join('\n\n'),
  }
}

const SIDE_QUESTION_STARTERS = ['说人话解释这段内容', '拆解这段逻辑的边界与风险', '结合代码举个具体例子']
const SIDE_QUESTION_GENERAL_STARTERS = ['总结当前主会话的进展与结论', '解释刚才修改方案的核心思路', '检查当前方案还有哪些潜在风险']

export function UawSideQuestionPanel({
  open = false,
  variant = 'floating',
  keepMounted = false,
  quote = '',
  turnId = '',
  nonce = 0,
  session = null,
  providerMeta = null,
  providers = [],
  cwd = '',
  compact = false,
  onClose,
  onClearQuote,
  onQuoteToComposer,
  onOpenFile,
  onPromoteToSubtopic,
  onActivityChange,
}) {
  const isDocked = variant === 'docked'
  const effectiveCwd = session?.cwd || cwd || ''
  const mainTurnCount = Array.isArray(session?.turns) ? session.turns.length : 0
  const fileLinkMenu = useUawFileLinkContextMenu({
    cwd: effectiveCwd,
    targetId: session?.targetId || 'local',
    onOpenFile,
    openLabel: compact ? '在工作台预览' : '在右侧预览',
  })
  const closeFileLinkMenu = fileLinkMenu.closeMenu

  useEffect(() => {
    if (!open) closeFileLinkMenu()
  }, [open, session?.sessionKey, closeFileLinkMenu])

  const runnableProviders = useMemo(() => {
    const list = (Array.isArray(providers) ? providers : []).filter(
      (p) => p && !p.capabilities?.readOnly && p.id !== 'chatgpt-web',
    )
    if (list.length > 0) return list
    return providerMeta ? [providerMeta] : []
  }, [providers, providerMeta])

  const defaultProviderId =
    session?.providerId || providerMeta?.id || runnableProviders[0]?.id || ''

  const [messages, setMessages] = useState([])
  const [draft, setDraft] = useState('')
  const [quoteExpanded, setQuoteExpanded] = useState(false)
  const [activeRequestId, setActiveRequestId] = useState('')
  const [copiedId, setCopiedId] = useState('')
  const [includeMainContext, setIncludeMainContext] = useState(true)
  const [allowReadTools, setAllowReadTools] = useState(false)
  const [selectedProviderId, setSelectedProviderId] = useState(defaultProviderId)
  const [fetchedConfig, setFetchedConfig] = useState(null)
  const [selectedModel, setSelectedModel] = useState('')
  const [selectedEffort, setSelectedEffort] = useState('')
  const [attachments, setAttachments] = useState([])
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState('')
  const [previewImage, setPreviewImage] = useState(null)
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const [runtimeMenuOpen, setRuntimeMenuOpen] = useState(false)
  const [expandedTraceIds, setExpandedTraceIds] = useState({})

  // `@` workspace file autocomplete
  const [atMatch, setAtMatch] = useState(null)
  const [atItems, setAtItems] = useState([])
  const [atIdx, setAtIdx] = useState(0)

  const inputRef = useRef(null)
  const bodyRef = useRef(null)
  const fileInputRef = useRef(null)
  const plusWrapRef = useRef(null)
  const plusBtnRef = useRef(null)
  const runtimeWrapRef = useRef(null)
  const runtimeBtnRef = useRef(null)
  const activeReqRef = useRef('')
  activeReqRef.current = activeRequestId
  const lastResetNonceRef = useRef(nonce)
  const lastSessionKeyRef = useRef(session?.sessionKey || '')
  const imeRef = useRef(null)
  if (!imeRef.current) imeRef.current = createImeCompositionTracker()
  const ime = imeRef.current

  const busy = Boolean(activeRequestId)

  // Follow main session's provider & reset side thread when switching main sessions
  useEffect(() => {
    const nextKey = session?.sessionKey || ''
    if (nextKey === lastSessionKeyRef.current) return
    lastSessionKeyRef.current = nextKey
    if (activeReqRef.current) {
      uawRpc('sideQuestion.cancel', { requestId: activeReqRef.current }).catch(() => {})
    }
    setMessages([])
    setDraft('')
    setAttachments([])
    setUploadError('')
    setQuoteExpanded(false)
    setActiveRequestId('')
    setExpandedTraceIds({})
    if (session?.providerId && session.providerId !== 'chatgpt-web') {
      setSelectedProviderId(session.providerId)
      setSelectedModel(session?.config?.current?.model || session?.model || '')
      setSelectedEffort(session?.config?.current?.effort || session?.effort || '')
    }
  }, [session?.sessionKey, session?.providerId, session?.model, session?.effort, session?.config?.current?.model, session?.config?.current?.effort])

  // Ensure a valid selectedProviderId when providers load
  useEffect(() => {
    if (!selectedProviderId && defaultProviderId) {
      setSelectedProviderId(defaultProviderId)
    }
  }, [selectedProviderId, defaultProviderId])

  const effectiveProviderId = selectedProviderId || defaultProviderId
  const effectiveProviderMeta = useMemo(
    () =>
      runnableProviders.find((p) => p.id === effectiveProviderId) ||
      (providerMeta?.id === effectiveProviderId ? providerMeta : null) ||
      runnableProviders[0] ||
      providerMeta ||
      null,
    [runnableProviders, effectiveProviderId, providerMeta],
  )

  const usesMainConfig = Boolean(
    session?.config && effectiveProviderId && session?.providerId === effectiveProviderId,
  )

  // Lazily fetch provider config only while panel is visible and differs from main session config
  useEffect(() => {
    if (!open || !effectiveProviderId || usesMainConfig) {
      if (usesMainConfig) setFetchedConfig(null)
      return undefined
    }
    let cancelled = false
    uawRpc('config.get', { providerId: effectiveProviderId, targetId: 'local' })
      .then((cfg) => {
        if (!cancelled && cfg) setFetchedConfig(cfg)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open, effectiveProviderId, usesMainConfig])

  const activeConfig = usesMainConfig ? session.config : fetchedConfig
  const configModels = Array.isArray(activeConfig?.models) ? activeConfig.models : []
  const configEfforts = Array.isArray(activeConfig?.efforts) ? activeConfig.efforts : []
  const resolvedModel =
    selectedModel ||
    activeConfig?.current?.model ||
    (usesMainConfig ? session?.model || '' : '') ||
    configModels[0]?.id ||
    ''
  const resolvedEffort =
    selectedEffort ||
    activeConfig?.current?.effort ||
    (usesMainConfig ? session?.effort || '' : '') ||
    ''

  // Reset side thread only when opened on a fresh selection (`nonce` changes),
  // preserving conversation across inspector tab switches when `keepMounted` is true.
  useEffect(() => {
    if (nonce !== lastResetNonceRef.current) {
      lastResetNonceRef.current = nonce
      if (activeReqRef.current) {
        uawRpc('sideQuestion.cancel', { requestId: activeReqRef.current }).catch(() => {})
      }
      setMessages([])
      setDraft('')
      setAttachments([])
      setUploadError('')
      setQuoteExpanded(false)
      setActiveRequestId('')
      setExpandedTraceIds({})
    } else if (!keepMounted && !open) {
      return
    }
    if (open) {
      requestAnimationFrame(() => {
        if (document.activeElement?.closest?.('[role="tablist"]')) return
        inputRef.current?.focus?.()
      })
    }
  }, [open, nonce, keepMounted])

  // Auto-grow textarea cleanly like Main Composer (up to 160px)
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    const nextH = Math.max(36, Math.min(160, el.scrollHeight || 36))
    el.style.height = `${nextH}px`
  }, [draft, open])

  // Close popovers on outside pointerdown or Escape (without closing panel)
  useEffect(() => {
    if (!plusMenuOpen && !runtimeMenuOpen) return undefined
    const onDown = (e) => {
      if (plusMenuOpen && plusWrapRef.current && !plusWrapRef.current.contains(e.target)) {
        setPlusMenuOpen(false)
      }
      if (runtimeMenuOpen && runtimeWrapRef.current && !runtimeWrapRef.current.contains(e.target)) {
        setRuntimeMenuOpen(false)
      }
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        if (plusMenuOpen) {
          setPlusMenuOpen(false)
          plusBtnRef.current?.focus()
        }
        if (runtimeMenuOpen) {
          setRuntimeMenuOpen(false)
          runtimeBtnRef.current?.focus()
        }
      }
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [plusMenuOpen, runtimeMenuOpen])

  // `@` workspace file search
  useEffect(() => {
    if (!open || !atMatch || !effectiveCwd) {
      setAtItems([])
      return undefined
    }
    let cancelled = false
    const timer = setTimeout(() => {
      uawRpc('files.search', { cwd: effectiveCwd, query: atMatch.query, limit: 10 })
        .then((res) => {
          if (cancelled) return
          const items = Array.isArray(res?.items) ? res.items : []
          setAtItems(items)
          setAtIdx(0)
        })
        .catch(() => {
          if (!cancelled) setAtItems([])
        })
    }, 90)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, atMatch, effectiveCwd])

  // Report live message/busy count back to inspector tab badge
  useEffect(() => {
    if (!onActivityChange) return
    const turnCount = messages.filter((m) => m.role === 'user').length
    onActivityChange({
      turnCount,
      busy,
      hasQuote: Boolean(String(quote || '').trim()),
    })
  }, [onActivityChange, messages, busy, quote])

  // Cancel any in-flight side question on unmount
  useEffect(() => {
    return () => {
      if (activeReqRef.current) {
        uawRpc('sideQuestion.cancel', { requestId: activeReqRef.current }).catch(() => {})
      }
    }
  }, [])

  // Subscribe to SSE deltas, reasoning, read-tool steps & completion for active side question
  useEffect(() => {
    if (!activeRequestId) return undefined
    const targetReqId = activeRequestId
    return subscribeUawStream((ev) => {
      if (!ev || ev.requestId !== targetReqId) return
      const type = ev.type
      if (type === 'sideQuestion.delta') {
        setMessages((prev) =>
          prev.map((m) =>
            m.requestId === targetReqId && m.role === 'assistant'
              ? {
                  ...m,
                  text: typeof ev.text === 'string' ? ev.text : (m.text || '') + String(ev.delta || ''),
                  streaming: true,
                }
              : m,
          ),
        )
      } else if (type === 'sideQuestion.reasoning') {
        setMessages((prev) =>
          prev.map((m) =>
            m.requestId === targetReqId && m.role === 'assistant'
              ? {
                  ...m,
                  reasoning: typeof ev.text === 'string' ? ev.text : (m.reasoning || '') + String(ev.delta || ''),
                  streaming: true,
                }
              : m,
          ),
        )
      } else if (type === 'sideQuestion.step') {
        setMessages((prev) =>
          prev.map((m) =>
            m.requestId === targetReqId && m.role === 'assistant'
              ? {
                  ...m,
                  steps: Array.isArray(ev.steps) ? ev.steps : m.steps || [],
                  streaming: true,
                }
              : m,
          ),
        )
      } else if (type === 'sideQuestion.completed') {
        setMessages((prev) =>
          prev.map((m) =>
            m.requestId === targetReqId && m.role === 'assistant'
              ? {
                  ...m,
                  text: ev.answer || m.text || (ev.cancelled ? '已停止回答。' : '（无返回内容）'),
                  reasoning: ev.reasoning || m.reasoning || '',
                  steps: Array.isArray(ev.steps) && ev.steps.length > 0 ? ev.steps : m.steps || [],
                  streaming: false,
                  cancelled: Boolean(ev.cancelled),
                  model: ev.model || m.model || '',
                  providerId: ev.providerId || m.providerId || '',
                  providerName: ev.providerName || m.providerName || '',
                  durationMs: typeof ev.durationMs === 'number' ? ev.durationMs : m.durationMs ?? null,
                }
              : m,
          ),
        )
        setActiveRequestId((cur) => (cur === targetReqId ? '' : cur))
      } else if (type === 'sideQuestion.error') {
        setMessages((prev) =>
          prev.map((m) =>
            m.requestId === targetReqId && m.role === 'assistant'
              ? {
                  ...m,
                  streaming: false,
                  error: ev.error || '侧边追问请求失败',
                }
              : m,
          ),
        )
        setActiveRequestId((cur) => (cur === targetReqId ? '' : cur))
      }
    })
  }, [activeRequestId])

  // Auto-scroll to bottom while messages stream in
  useEffect(() => {
    const el = bodyRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [messages])

  // Escape closes Side Question panel (respecting open popovers/menus/modals & IME composition)
  useEffect(() => {
    if (!open) return undefined
    const onKey = (e) => {
      if (isImeComposingEvent(e)) return
      if (e.key === 'Escape') {
        if (previewImage || plusMenuOpen || runtimeMenuOpen || atMatch) return
        if (
          document.querySelector(
            '.uaw-modal-backdrop, .uaw-ctx-menu, .uaw-menu-pop, .uaw-shortcuts-pop, [data-uaw-find-bar]',
          )
        ) {
          return
        }
        e.preventDefault()
        e.stopPropagation()
        if (activeReqRef.current) {
          uawRpc('sideQuestion.cancel', { requestId: activeReqRef.current }).catch(() => {})
          setActiveRequestId('')
        }
        onClose?.()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, onClose, previewImage, plusMenuOpen, runtimeMenuOpen, atMatch])

  const handleUploadFiles = useCallback(async (fileList) => {
    const files = Array.from(fileList || []).filter(Boolean)
    if (!files.length) return
    const { accepted, rejected } = validateFilesForUpload(files)
    if (rejected.length > 0) {
      setUploadError(rejected.map((r) => `${r.name}: ${r.reason}`).join('；'))
    } else {
      setUploadError('')
    }
    if (!accepted.length) return
    setUploading(true)
    try {
      const uploaded = []
      for (const file of accepted) {
        const res = await uawUploadFile(file)
        if (res?.attachment) uploaded.push(res.attachment)
      }
      if (uploaded.length > 0) {
        setAttachments((prev) => [...prev, ...uploaded].slice(0, 8))
      }
    } catch (err) {
      setUploadError(err?.message || '上传附件失败')
    } finally {
      setUploading(false)
    }
  }, [])

  const applyAtSelection = useCallback(
    (item) => {
      if (!item || !atMatch) return
      const relPath = item.path || item.relativePath || item.name || ''
      if (!relPath) return
      const next = `${draft.slice(0, atMatch.start)}@${relPath} ${draft.slice(atMatch.end)}`
      setDraft(next)
      setAtMatch(null)
      setAtItems([])
      requestAnimationFrame(() => {
        const el = inputRef.current
        if (el) {
          const caret = atMatch.start + relPath.length + 2
          el.focus()
          el.setSelectionRange?.(caret, caret)
        }
      })
    },
    [draft, atMatch],
  )

  const sendQuestion = useCallback(
    async (rawQuestion) => {
      const q = String(rawQuestion ?? draft).trim()
      const attachedList = rawQuestion === undefined ? attachments : []
      if ((!q && attachedList.length === 0) || busy) return

      const reqId = `sq-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const priorHistory = messages
        .filter((m) => !m.error && String(m.text || '').trim())
        .map((m) => ({ role: m.role, text: m.text }))

      const attachedQuote = messages.length === 0 ? String(quote || '').trim() : ''
      const references = extractAtReferences(q)
      const userMsg = {
        id: `${reqId}-u`,
        role: 'user',
        text: q,
        quote: attachedQuote,
        attachments: attachedList,
      }
      const assistantMsg = {
        id: `${reqId}-a`,
        requestId: reqId,
        role: 'assistant',
        text: '',
        reasoning: '',
        steps: [],
        streaming: true,
        error: '',
        providerId: effectiveProviderId,
        providerName: effectiveProviderMeta?.shortName || effectiveProviderMeta?.name || effectiveProviderId,
        model: resolvedModel,
      }

      setDraft('')
      setAttachments([])
      setUploadError('')
      setAtMatch(null)
      setAtItems([])
      setMessages((prev) => [...prev, userMsg, assistantMsg])
      setActiveRequestId(reqId)

      try {
        const res = await uawRpc('sideQuestion.ask', {
          requestId: reqId,
          sessionKey: session?.sessionKey || '',
          quote,
          question: q,
          turnId,
          history: priorHistory,
          includeMainContext,
          allowReadTools,
          attachments: attachedList,
          references,
          providerId: effectiveProviderId,
          model: resolvedModel,
          effort: resolvedEffort,
        })
        setMessages((prev) =>
          prev.map((m) =>
            m.requestId === reqId && m.role === 'assistant'
              ? {
                  ...m,
                  text: res?.answer || m.text || (res?.cancelled ? '已停止回答。' : '（无返回内容）'),
                  reasoning: res?.reasoning || m.reasoning || '',
                  steps: Array.isArray(res?.steps) && res.steps.length > 0 ? res.steps : m.steps || [],
                  streaming: false,
                  cancelled: Boolean(evCancelled(res)),
                  model: res?.model || m.model || '',
                  providerId: res?.providerId || m.providerId || '',
                  providerName: res?.providerName || m.providerName || '',
                  durationMs: typeof res?.durationMs === 'number' ? res.durationMs : m.durationMs ?? null,
                }
              : m,
          ),
        )
      } catch (err) {
        setMessages((prev) =>
          prev.map((m) =>
            m.requestId === reqId && m.role === 'assistant'
              ? {
                  ...m,
                  streaming: false,
                  error: err?.message || '侧边追问失败',
                }
              : m,
          ),
        )
      } finally {
        if (activeReqRef.current === reqId) {
          setActiveRequestId('')
        }
        requestAnimationFrame(() => inputRef.current?.focus?.())
      }
    },
    [
      allowReadTools,
      attachments,
      busy,
      draft,
      effectiveProviderId,
      effectiveProviderMeta?.name,
      effectiveProviderMeta?.shortName,
      includeMainContext,
      messages,
      quote,
      resolvedEffort,
      resolvedModel,
      session?.sessionKey,
      turnId,
    ],
  )

  const handleStop = useCallback(() => {
    const reqId = activeReqRef.current
    if (!reqId) return
    uawRpc('sideQuestion.cancel', { requestId: reqId }).catch(() => {})
  }, [])

  const handleCopy = useCallback(async (id, text) => {
    const ok = await copyText(text)
    if (!ok) return
    setCopiedId(id)
    setTimeout(() => setCopiedId((cur) => (cur === id ? '' : cur)), 1400)
  }, [])

  if (!open && !keepMounted) return null

  const cleanQuote = String(quote || '').trim()
  const isLongQuote = cleanQuote.length > 180 || cleanQuote.split('\n').length > 3
  const starters = cleanQuote ? SIDE_QUESTION_STARTERS : SIDE_QUESTION_GENERAL_STARTERS
  const providerDisplayName =
    effectiveProviderMeta?.shortName ||
    String(effectiveProviderMeta?.name || effectiveProviderId || 'Agent').replace(/\s+CLI$/i, '')
  const hasContent = Boolean(draft.trim() || attachments.length > 0)

  return (
    <aside
      className={
        'uaw-sq-panel' +
        (isDocked ? ' is-docked' : '') +
        (compact && !isDocked ? ' is-compact' : '')
      }
      role={isDocked ? 'region' : 'dialog'}
      aria-label="Side Question 侧边追问"
      data-uaw-side-question-panel=""
      hidden={!open}
    >
      {/* Calm Slim Context Strip (no loud red banner) */}
      <div className="uaw-sq-head">
        <div className="uaw-sq-head-left">
          {session ? (
            <button
              type="button"
              className={'uaw-sq-ctx-pill' + (includeMainContext ? ' is-linked' : '')}
              data-uaw-sq-ctx-toggle=""
              aria-pressed={includeMainContext}
              title={
                includeMainContext
                  ? `已自动载入主会话上下文（含标题、工作目录、已改文件、计划与最近对话，共 ${mainTurnCount} 轮）· 回答不会写入主对话 · 点击可关闭`
                  : '当前未携带主会话历史上下文 · 点击重新关联主会话'
              }
              onClick={() => setIncludeMainContext((v) => !v)}
            >
              <span className={'uaw-sq-ctx-dot' + (includeMainContext ? ' is-on' : '')} aria-hidden="true" />
              <span>
                {includeMainContext
                  ? mainTurnCount > 0
                    ? `已关联主会话 · ${mainTurnCount} 轮`
                    : '已关联主会话'
                  : '独立追问'}
              </span>
            </button>
          ) : (
            <span className="uaw-sq-ctx-pill is-static">
              <SideQuestionIcon size={12} />
              <span>临时侧边问答</span>
            </span>
          )}
        </div>

        <div className="uaw-sq-head-actions">
          {isDocked && session && onPromoteToSubtopic && messages.length > 0 && !busy && (
            <button
              type="button"
              className="uaw-sq-head-btn"
              data-uaw-sq-promote=""
              title="将当前侧边讨论升级为正式 Coding Agent 子话题（可写代码与运行命令）"
              onClick={() => onPromoteToSubtopic(buildPromotionSummary(messages, cleanQuote))}
            >
              <CornerDownRightIcon size={12} />
              <span>转为子话题</span>
            </button>
          )}
          {messages.length > 0 && !busy && (
            <button
              type="button"
              className="uaw-sq-head-btn"
              data-uaw-sq-clear=""
              title="清空当前侧边追问记录"
              onClick={() => {
                setMessages([])
                setExpandedTraceIds({})
              }}
            >
              清空
            </button>
          )}
          {!isDocked && (
            <button
              type="button"
              className="uaw-sq-close"
              data-uaw-sq-close=""
              aria-label="关闭 Side Question"
              title="关闭 (Esc)"
              onClick={() => {
                if (activeReqRef.current) {
                  uawRpc('sideQuestion.cancel', { requestId: activeReqRef.current }).catch(() => {})
                  setActiveRequestId('')
                }
                onClose?.()
              }}
            >
              <CloseIcon size={14} />
            </button>
          )}
        </div>
      </div>

      {/* Main-Session-Identical Conversation Stream */}
      <div className="uaw-sq-body" ref={bodyRef} onContextMenu={fileLinkMenu.handleContextMenu}>
        {messages.length === 0 ? (
          <div className="uaw-sq-empty">
            <div className="uaw-sq-empty-hero">
              <span className="uaw-sq-empty-mark" aria-hidden="true">
                <SideQuestionIcon size={18} />
              </span>
              <h3 className="uaw-sq-empty-title">
                {cleanQuote ? '针对选中片段追问' : '侧边对话'}
              </h3>
              <p className="uaw-sq-empty-sub">
                {session && includeMainContext
                  ? `已同步主会话上下文（含已改文件与最近对话），提问不写入主会话；划词按 ${MOD_KEY_LABEL}E 可精准聚焦片段。`
                  : `独立侧边问答，不写入主会话上下文；可在左侧对话划词按 ${MOD_KEY_LABEL}E 带入片段。`}
              </p>
            </div>
            <div className="uaw-sq-starters">
              {starters.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  className="uaw-sq-starter"
                  data-uaw-sq-starter={starter}
                  onClick={() => void sendQuestion(starter)}
                >
                  <SparklesIcon size={13} className="uaw-sq-starter-ic" />
                  <span>{starter}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="uaw-sq-messages">
            {messages.map((m) =>
              m.role === 'user' ? (
                <div key={m.id} className="uaw-sq-msg is-user">
                  <div className="uaw-sq-user-bubble">
                    {m.quote && (
                      <div className="uaw-user-quote is-compact">
                        <div className="uaw-user-quote-label">
                          <QuoteIcon size={10} />
                          <span>引用片段</span>
                        </div>
                        <div className="uaw-user-quote-text">{m.quote}</div>
                      </div>
                    )}
                    {Array.isArray(m.attachments) && m.attachments.length > 0 && (
                      <div className="uaw-sq-msg-atts">
                        {m.attachments.map((att, idx) => {
                          const imgSrc = resolveRenderableImageSrc(att)
                          return imgSrc ? (
                            <button
                              key={att.id || att.path || idx}
                              type="button"
                              className="uaw-sq-att-thumb"
                              title={att.name || '预览图片'}
                              onClick={() => setPreviewImage({ src: imgSrc, name: att.name || '图片' })}
                            >
                              <img src={imgSrc} alt={att.name || '附件'} />
                            </button>
                          ) : (
                            <span key={att.id || att.path || idx} className="uaw-sq-att-pill">
                              <PaperclipIcon size={11} />
                              <span>{att.name || '附件'}</span>
                            </span>
                          )
                        })}
                      </div>
                    )}
                    {m.text && <div className="uaw-user-text">{m.text}</div>}
                  </div>
                </div>
              ) : (
                <div key={m.id} className="uaw-sq-msg is-assistant">
                  {(m.reasoning || (Array.isArray(m.steps) && m.steps.length > 0)) && (
                    <div className="uaw-sq-trace">
                      <button
                        type="button"
                        className="uaw-sq-trace-toggle"
                        aria-expanded={Boolean(expandedTraceIds[m.id])}
                        onClick={() =>
                          setExpandedTraceIds((prev) => ({ ...prev, [m.id]: !prev[m.id] }))
                        }
                      >
                        {m.streaming && !m.text ? (
                          <span className="uaw-spin-xs" />
                        ) : expandedTraceIds[m.id] ? (
                          <ChevronDownIcon size={11} />
                        ) : (
                          <ChevronRightIcon size={11} />
                        )}
                        <span>
                          {m.steps?.length > 0
                            ? `${m.streaming ? '正在检查' : '已检查'} ${m.steps.length} 项上下文`
                            : m.streaming && !m.text
                              ? '正在思考…'
                              : '已思考'}
                        </span>
                      </button>
                      {expandedTraceIds[m.id] && (
                        <div className="uaw-sq-trace-body">
                          {Array.isArray(m.steps) && m.steps.length > 0 && (
                            <ul className="uaw-sq-trace-steps">
                              {m.steps.map((st) => (
                                <li key={st.id}>{st.label}</li>
                              ))}
                            </ul>
                          )}
                          {m.reasoning && <pre className="uaw-sq-trace-reason">{m.reasoning}</pre>}
                        </div>
                      )}
                    </div>
                  )}

                  {m.error ? (
                    <div className="uaw-sq-error" role="alert">
                      {m.error}
                    </div>
                  ) : m.text ? (
                    <UawMarkdown text={m.text} streaming={Boolean(m.streaming)} onOpenFile={onOpenFile} />
                  ) : (
                    <div className="uaw-sq-thinking">
                      <span className="uaw-spin-xs" />
                      <span>{allowReadTools ? '正在阅读上下文并回答…' : '正在思考回答…'}</span>
                    </div>
                  )}

                  {!m.streaming && !m.error && m.text && (
                    <div className="uaw-sq-msg-foot">
                      <button
                        type="button"
                        className="uaw-sq-foot-btn"
                        title="复制回答"
                        onClick={() => void handleCopy(m.id, m.text)}
                      >
                        {copiedId === m.id ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                        <span>{copiedId === m.id ? '已复制' : '复制'}</span>
                      </button>
                      {onQuoteToComposer && (
                        <button
                          type="button"
                          className="uaw-sq-foot-btn"
                          title="将此回答作为引用带回主对话输入框"
                          onClick={() => {
                            onQuoteToComposer({ text: m.text, turnId, source: 'side-question' })
                            if (!isDocked) onClose?.()
                          }}
                        >
                          <QuoteIcon size={12} />
                          <span>带回主对话</span>
                        </button>
                      )}
                      <span className="uaw-sq-foot-meta">
                        {m.providerId && <RuntimeMark providerId={m.providerId} size={11} />}
                        {m.model ? <span>{m.model}</span> : m.providerName ? <span>{m.providerName}</span> : null}
                        {m.durationMs != null && <span>· {formatDuration(m.durationMs)}</span>}
                      </span>
                    </div>
                  )}
                </div>
              ),
            )}
          </div>
        )}
      </div>

      {/* Main-Session-Identical Floating Elevated Composer Card */}
      <div className="uaw-sq-composer-wrap">
        <div className="uaw-composer-card is-sq">
          {/* `@` Workspace File Autocomplete Popover */}
          {atMatch && atItems.length > 0 && (
            <div className="uaw-autocomplete uaw-sq-autocomplete" role="listbox" aria-label="引用工作区文件">
              <div className="uaw-autocomplete-head">引用工作区文件 (@)</div>
              {atItems.map((item, idx) => (
                <button
                  key={item.absolutePath || item.path || idx}
                  type="button"
                  role="option"
                  aria-selected={idx === atIdx}
                  className={'uaw-autocomplete-row' + (idx === atIdx ? ' is-active' : '')}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    applyAtSelection(item)
                  }}
                >
                  <strong>{item.name || item.path?.split('/').pop()}</strong>
                  <span>{item.path}</span>
                </button>
              ))}
            </div>
          )}

          {/* Inline Selection Quote Attachment inside Card (exact Main Chat `.uaw-composer-quote` grammar) */}
          {cleanQuote && (
            <div className={'uaw-sq-quote' + (quoteExpanded ? ' is-expanded' : '')} data-uaw-sq-quote="">
              <div className="uaw-sq-quote-bar">
                <span className="uaw-sq-quote-label">
                  <QuoteIcon size={11} />
                  <span>选中片段</span>
                </span>
                <div className="uaw-sq-quote-acts">
                  {onQuoteToComposer && (
                    <button
                      type="button"
                      className="uaw-sq-quote-toggle"
                      data-uaw-sq-quote-main=""
                      title="将此引用片段转入主输入框"
                      onClick={() => {
                        onQuoteToComposer({ text: cleanQuote, turnId, source: 'side-question' })
                        if (!isDocked) onClose?.()
                      }}
                    >
                      <span>引用到主对话</span>
                    </button>
                  )}
                  {isLongQuote && (
                    <button
                      type="button"
                      className="uaw-sq-quote-toggle"
                      onClick={() => setQuoteExpanded((v) => !v)}
                    >
                      {quoteExpanded ? <ChevronDownIcon size={11} /> : <ChevronRightIcon size={11} />}
                      <span>{quoteExpanded ? '收起' : '展开'}</span>
                    </button>
                  )}
                  {isDocked && onClearQuote && (
                    <button
                      type="button"
                      className="uaw-sq-quote-clear"
                      title="移除选中片段"
                      aria-label="移除选中片段"
                      onClick={onClearQuote}
                    >
                      <CloseIcon size={11} />
                    </button>
                  )}
                </div>
              </div>
              <div className="uaw-sq-quote-text">{cleanQuote}</div>
            </div>
          )}

          {/* Uploaded Image / File Chips inside Card */}
          {attachments.length > 0 && (
            <div className="uaw-composer-chips uaw-sq-chips">
              {attachments.map((att, idx) => {
                const imgSrc = resolveRenderableImageSrc(att)
                return (
                  <span key={att.id || att.path || idx} className="uaw-chip">
                    {imgSrc ? (
                      <button
                        type="button"
                        className="uaw-sq-chip-thumb"
                        onClick={() => setPreviewImage({ src: imgSrc, name: att.name || '图片' })}
                      >
                        <img src={imgSrc} alt={att.name || '图片'} />
                      </button>
                    ) : (
                      <PaperclipIcon size={11} className="uaw-chip-ic" />
                    )}
                    <span className="uaw-chip-name" title={att.name}>
                      {att.name || '附件'}
                      {att.size ? ` (${formatFileSize(att.size)})` : ''}
                    </span>
                    <button
                      type="button"
                      className="uaw-chip-rm"
                      aria-label="移除附件"
                      onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <CloseIcon size={10} />
                    </button>
                  </span>
                )
              })}
            </div>
          )}

          {uploadError && (
            <div className="uaw-sq-upload-err" role="alert">
              {uploadError}
            </div>
          )}

          {/* Borderless Multi-Line Textarea (identical to Main Chat `.uaw-composer-input`) */}
          <textarea
            ref={inputRef}
            className="uaw-composer-input uaw-sq-input"
            data-uaw-sq-input=""
            rows={1}
            value={draft}
            disabled={busy}
            placeholder={
              cleanQuote
                ? '针对选中片段追问，@ 引用文件…'
                : '针对当前对话追问，@ 引用文件…'
            }
            onChange={(e) => {
              const val = e.target.value
              setDraft(val)
              setAtMatch(detectAtQuery(val, e.target.selectionStart))
            }}
            onClick={(e) => setAtMatch(detectAtQuery(e.target.value, e.target.selectionStart))}
            onPaste={(e) => {
              const directFiles = [...(e.clipboardData?.files || [])]
              const itemFiles =
                directFiles.length > 0
                  ? directFiles
                  : [...(e.clipboardData?.items || [])]
                      .filter((item) => item?.kind === 'file')
                      .map((item) => item.getAsFile?.())
                      .filter(Boolean)
              if (itemFiles.length > 0) {
                e.preventDefault()
                void handleUploadFiles(itemFiles)
              }
            }}
            onCompositionStart={ime.onCompositionStart}
            onCompositionUpdate={ime.onCompositionUpdate}
            onCompositionEnd={ime.onCompositionEnd}
            onBlur={ime.reset}
            onKeyDown={(e) => {
              if (ime.shouldIgnoreKeyDown(e)) return
              if (atMatch && atItems.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setAtIdx((cur) => (cur + 1) % atItems.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setAtIdx((cur) => (cur <= 0 ? atItems.length - 1 : cur - 1))
                  return
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  applyAtSelection(atItems[atIdx] || atItems[0])
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setAtMatch(null)
                  setAtItems([])
                  return
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void sendQuestion()
              }
            }}
          />

          {/* Main-Session-Identical Bottom Toolbar Row */}
          <div className="uaw-composer-bar uaw-sq-composer-bar">
            <div className="uaw-composer-left">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  if (e.target.files?.length) void handleUploadFiles(e.target.files)
                  e.target.value = ''
                }}
              />

              <div className="uaw-plus-wrap" ref={plusWrapRef}>
                <button
                  ref={plusBtnRef}
                  type="button"
                  className="uaw-composer-add uaw-sq-add-btn"
                  disabled={busy || uploading}
                  aria-label="添加附件或切换只读工具"
                  aria-haspopup="menu"
                  aria-expanded={plusMenuOpen}
                  title="上传图片/文件、@ 引用或切换只读查代码"
                  onClick={() => {
                    setRuntimeMenuOpen(false)
                    setPlusMenuOpen((v) => !v)
                  }}
                >
                  <PlusIcon size={15} />
                </button>

                {plusMenuOpen && (
                  <div className="uaw-menu-pop uaw-plus-pop" role="menu">
                    <button
                      type="button"
                      role="menuitem"
                      className="uaw-menu-item"
                      onClick={() => {
                        setPlusMenuOpen(false)
                        fileInputRef.current?.click()
                      }}
                    >
                      <PaperclipIcon size={14} />
                      <span>{uploading ? '上传中…' : '上传图片或文件'}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="uaw-menu-item"
                      disabled={!effectiveCwd}
                      onClick={() => {
                        setPlusMenuOpen(false)
                        const nextVal = draft + (!draft || draft.endsWith(' ') ? '@' : ' @')
                        setDraft(nextVal)
                        setAtMatch(detectAtQuery(nextVal, nextVal.length))
                        inputRef.current?.focus()
                      }}
                    >
                      <AtSignIcon size={14} />
                      <span>引用工作区文件 (@)</span>
                    </button>
                    <div className="uaw-menu-sep" />
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={allowReadTools}
                      data-uaw-sq-read-tools-toggle=""
                      className={'uaw-menu-item' + (allowReadTools ? ' is-selected' : '')}
                      onClick={() => {
                        setAllowReadTools((v) => !v)
                        setPlusMenuOpen(false)
                      }}
                    >
                      <FileCodeIcon size={14} />
                      <div className="uaw-menu-item-copy">
                        <strong>允许只读查看代码</strong>
                        <small>仅读文件/检索，严禁修改文件</small>
                      </div>
                      {allowReadTools && <CheckIcon size={14} className="uaw-menu-check" />}
                    </button>
                  </div>
                )}
              </div>

              {/* Compact Runtime Picker (Switch Coding Agent for Side Chat) */}
              {runnableProviders.length > 1 && (
                <div className="uaw-plus-wrap" ref={runtimeWrapRef}>
                  <button
                    ref={runtimeBtnRef}
                    type="button"
                    className={'uaw-ghost-select uaw-sq-rt-btn' + (runtimeMenuOpen ? ' is-open' : '')}
                    data-uaw-sq-runtime-trigger=""
                    disabled={busy}
                    aria-label="切换侧边对话使用的 Agent"
                    aria-haspopup="menu"
                    aria-expanded={runtimeMenuOpen}
                    title={`当前侧边对话 Agent：${providerDisplayName}（点击可切换其他 Agent）`}
                    onClick={() => {
                      setPlusMenuOpen(false)
                      setRuntimeMenuOpen((v) => !v)
                    }}
                  >
                    <RuntimeMark providerId={effectiveProviderId} size={13} />
                    <span className="uaw-sq-rt-label">{providerDisplayName}</span>
                    <ChevronDownIcon size={11} />
                  </button>

                  {runtimeMenuOpen && (
                    <div className="uaw-menu-pop uaw-plus-pop uaw-sq-rt-pop" role="menu" aria-label="选择侧边对话 Agent">
                      <div className="uaw-menu-group-label">侧边对话 Agent</div>
                      {runnableProviders.map((p) => {
                        const active = p.id === effectiveProviderId
                        const label = p.shortName || String(p.name || p.id).replace(/\s+CLI$/i, '')
                        return (
                          <button
                            key={p.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={active}
                            data-uaw-sq-runtime-opt={p.id}
                            className={'uaw-menu-item' + (active ? ' is-selected' : '')}
                            onClick={() => {
                              setSelectedProviderId(p.id)
                              setSelectedModel('')
                              setSelectedEffort('')
                              setRuntimeMenuOpen(false)
                            }}
                          >
                            <RuntimeMark providerId={p.id} size={14} />
                            <span>{label}</span>
                            {active && <CheckIcon size={14} className="uaw-menu-check" />}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}

              {allowReadTools && (
                <button
                  type="button"
                  className="uaw-sq-mode-pill"
                  title="已开启只读查代码模式（点击切回极速纯问答）"
                  onClick={() => setAllowReadTools(false)}
                >
                  <FileCodeIcon size={11} />
                  <span>读代码</span>
                </button>
              )}
            </div>

            <div className="uaw-composer-right">
              {configModels.length > 0 && (
                <ModelEffortPicker
                  models={configModels}
                  model={resolvedModel}
                  efforts={configEfforts}
                  effort={resolvedEffort}
                  disabled={busy}
                  placement="top"
                  align="end"
                  onModelChange={(nextModel) => setSelectedModel(nextModel)}
                  onEffortChange={(nextEffort) => setSelectedEffort(nextEffort)}
                />
              )}

              {busy ? (
                <button
                  type="button"
                  className="uaw-send-btn is-stop uaw-sq-send"
                  data-uaw-sq-stop=""
                  aria-label="停止回答"
                  title="停止"
                  onClick={handleStop}
                >
                  <StopSquareIcon size={12} />
                </button>
              ) : (
                <button
                  type="button"
                  className="uaw-send-btn uaw-sq-send"
                  data-uaw-sq-send=""
                  aria-label="发送 Side Question"
                  title="发送 (Enter)"
                  disabled={!hasContent || uploading}
                  onClick={() => void sendQuestion()}
                >
                  <ArrowUpIcon size={15} />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Calm Footnote Matching Main Chat */}
        <div className="uaw-sq-composer-foot">
          <span>{providerDisplayName}</span>
          <span>·</span>
          <span>{allowReadTools ? '只读查代码' : '只读纯问答'}</span>
          <span>·</span>
          <span>不写入主对话</span>
        </div>
      </div>

      <UawImageLightbox image={previewImage} onClose={() => setPreviewImage(null)} />
      {fileLinkMenu.overlay}
    </aside>
  )
}

function evCancelled(res) {
  return Boolean(res?.cancelled)
}
