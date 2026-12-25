/**
 * Timeline Text Selection Floating Toolbar (`Quote ⌘L` | `Side Question ⌘E`)
 * and Read-Only `Side Question` Panel (`UawSideQuestionPanel`).
 *
 * - In `UnifiedAgentWorkspace`, `UawSideQuestionPanel` renders docked inside
 *   the Right Inspector's `追问` tab (`variant="docked"`).
 * - In compact embedded `AgentChatWindowPlugin`, it falls back to an inline
 *   overlay (`variant="floating"` with `compact={true}`).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { createImeCompositionTracker, isImeComposingEvent } from '../shell/ime-guard.mjs'
import { formatDuration, subscribeUawStream, uawRpc } from './uaw-api.mjs'
import { UawMarkdown } from './uaw-markdown.jsx'
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  QuoteIcon,
  SideQuestionIcon,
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

  // Pick the last visible client rect (so the pill anchors near the end of the selected text,
  // matching Antigravity's floating pill ergonomics), falling back to getBoundingClientRect.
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

  // Hide if the selected line has scrolled completely outside the timeline container viewport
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
  selectionRef.current = selectionInfo

  const showQuote = Boolean(canQuote && onQuote)
  const showSideQuestion = Boolean(canSideQuestion && onSideQuestion)
  const enabled = showQuote || showSideQuestion

  const refreshSelection = useCallback(() => {
    if (!enabled) {
      setSelectionInfo(null)
      return
    }
    const next = readTimelineSelection(containerRef?.current)
    setSelectionInfo(next)
  }, [containerRef, enabled])

  const scheduleRefresh = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0
      refreshSelection()
    })
  }, [refreshSelection])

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

    const onSelectionChange = () => scheduleRefresh()
    const onMouseUp = () => scheduleRefresh()
    const onKeyUp = (e) => {
      if (e.key === 'Shift' || e.key.startsWith('Arrow')) scheduleRefresh()
    }
    const onMouseDown = (e) => {
      if (toolbarRef.current && toolbarRef.current.contains(e.target)) return
      if (selectionRef.current && !el?.contains(e.target)) {
        setSelectionInfo(null)
      }
    }
    const onScroll = () => {
      if (selectionRef.current) scheduleRefresh()
    }
    const onResize = () => {
      if (selectionRef.current) scheduleRefresh()
    }
    const onKeyDown = (e) => {
      if (isImeComposingEvent(e)) return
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
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onResize)
    if (el) {
      el.addEventListener('mouseup', onMouseUp)
      el.addEventListener('keyup', onKeyUp)
      el.addEventListener('scroll', onScroll, { passive: true })
    }
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onResize)
      if (el) {
        el.removeEventListener('mouseup', onMouseUp)
        el.removeEventListener('keyup', onKeyUp)
        el.removeEventListener('scroll', onScroll)
      }
    }
  }, [containerRef, enabled, scheduleRefresh, showQuote, showSideQuestion, triggerQuote, triggerSideQuestion])

  if (!enabled || !selectionInfo || typeof document === 'undefined') return null

  const estWidth = showQuote && showSideQuestion ? 274 : 154
  const pillHeight = 36
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800

  // Anchor near the bottom-right end of the selection, flipping above if near viewport bottom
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
        // Keep browser selection intact until button click completes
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

const SIDE_QUESTION_STARTERS = ['说人话', '解释这段逻辑', '举个例子']
const SIDE_QUESTION_GENERAL_STARTERS = ['总结当前进展', '解释刚才的方案', '列出关键风险']

export function UawSideQuestionPanel({
  open = false,
  variant = 'floating',
  keepMounted = false,
  quote = '',
  turnId = '',
  nonce = 0,
  session = null,
  providerMeta = null,
  compact = false,
  onClose,
  onClearQuote,
  onQuoteToComposer,
  onOpenFile,
  onActivityChange,
}) {
  const isDocked = variant === 'docked'
  const [messages, setMessages] = useState([])
  const [draft, setDraft] = useState('')
  const [quoteExpanded, setQuoteExpanded] = useState(false)
  const [activeRequestId, setActiveRequestId] = useState('')
  const [copiedId, setCopiedId] = useState('')
  const inputRef = useRef(null)
  const bodyRef = useRef(null)
  const activeReqRef = useRef('')
  activeReqRef.current = activeRequestId
  const lastResetNonceRef = useRef(nonce)
  const lastSessionKeyRef = useRef(session?.sessionKey || '')
  const imeRef = useRef(null)
  if (!imeRef.current) imeRef.current = createImeCompositionTracker()
  const ime = imeRef.current

  const busy = Boolean(activeRequestId)

  // Reset side thread when switching sessions
  useEffect(() => {
    const nextKey = session?.sessionKey || ''
    if (nextKey === lastSessionKeyRef.current) return
    lastSessionKeyRef.current = nextKey
    if (activeReqRef.current) {
      uawRpc('sideQuestion.cancel', { requestId: activeReqRef.current }).catch(() => {})
    }
    setMessages([])
    setDraft('')
    setQuoteExpanded(false)
    setActiveRequestId('')
  }, [session?.sessionKey])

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
      setQuoteExpanded(false)
      setActiveRequestId('')
    } else if (!keepMounted && !open) {
      return
    }
    if (open) {
      requestAnimationFrame(() => {
        inputRef.current?.focus?.()
      })
    }
  }, [open, nonce, keepMounted])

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

  // Subscribe to live streaming SSE events while a Side Question is running
  // (stays active even if the user temporarily switches to another inspector tab)
  useEffect(() => {
    if ((!open && !keepMounted) || !activeRequestId) return undefined
    const targetReqId = activeRequestId
    return subscribeUawStream({
      onEvent: ({ type, payload }) => {
        if (!payload || payload.requestId !== targetReqId) return
        if (type === 'sideQuestion.delta') {
          setMessages((prev) =>
            prev.map((m) =>
              m.requestId === targetReqId && m.role === 'assistant'
                ? {
                    ...m,
                    text:
                      typeof payload.text === 'string' && payload.text.length >= (m.text || '').length
                        ? payload.text
                        : (m.text || '') + String(payload.delta || ''),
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
                    text: payload.answer || m.text || (payload.cancelled ? '已停止回答。' : ''),
                    streaming: false,
                    cancelled: Boolean(payload.cancelled),
                    model: payload.model || m.model || '',
                    providerName: payload.providerName || m.providerName || '',
                    durationMs: typeof payload.durationMs === 'number' ? payload.durationMs : null,
                  }
                : m,
            ),
          )
          if (activeReqRef.current === targetReqId) setActiveRequestId('')
        } else if (type === 'sideQuestion.error') {
          setMessages((prev) =>
            prev.map((m) =>
              m.requestId === targetReqId && m.role === 'assistant'
                ? {
                    ...m,
                    streaming: false,
                    error: payload.error || '回答失败',
                  }
                : m,
            ),
          )
          if (activeReqRef.current === targetReqId) setActiveRequestId('')
        }
      },
    })
  }, [open, keepMounted, activeRequestId])

  // Scroll side thread to bottom on new output
  useEffect(() => {
    if (!open) return
    const el = bodyRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  }, [open, messages])

  // Auto-size textarea
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.max(32, Math.min(el.scrollHeight, 120))}px`
  }, [draft, open])

  // Close on Escape (skip if a higher-priority modal or find bar is focused)
  useEffect(() => {
    if (!open) return undefined
    const onKey = (e) => {
      if (isImeComposingEvent(e)) return
      if (e.key === 'Escape') {
        if (document.querySelector('dialog[open], .uaw-modal-backdrop, .uaw-img-lightbox')) return
        if (document.activeElement?.closest?.('[data-uaw-find-bar], .uaw-menu-pop')) return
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
  }, [open, onClose])

  const sendQuestion = useCallback(
    async (rawQuestion) => {
      const q = String(rawQuestion ?? draft).trim()
      if (!q || busy) return
      const reqId = `sq-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const priorHistory = messages
        .filter((m) => !m.error && String(m.text || '').trim())
        .map((m) => ({ role: m.role, text: m.text }))

      const userMsg = { id: `${reqId}-u`, role: 'user', text: q }
      const assistantMsg = {
        id: `${reqId}-a`,
        requestId: reqId,
        role: 'assistant',
        text: '',
        streaming: true,
        error: '',
      }
      setDraft('')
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
          providerId: session?.providerId || providerMeta?.id || '',
          model: session?.config?.current?.model || session?.model || '',
        })
        setMessages((prev) =>
          prev.map((m) =>
            m.requestId === reqId && m.role === 'assistant'
              ? {
                  ...m,
                  text: res?.answer || m.text || (res?.cancelled ? '已停止回答。' : '（无返回内容）'),
                  streaming: false,
                  cancelled: Boolean(res?.cancelled),
                  model: res?.model || m.model || '',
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
                  error: err?.message || 'Side Question 失败',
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
    [busy, draft, messages, providerMeta?.id, quote, session?.config?.current?.model, session?.model, session?.providerId, session?.sessionKey, turnId],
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
      <div className="uaw-sq-head">
        <div className="uaw-sq-head-left">
          <SideQuestionIcon size={14} className="uaw-sq-head-ic" />
          <strong className="uaw-sq-title">{isDocked ? '侧边追问' : 'Side Question'}</strong>
          <span className="uaw-sq-badge">不写入主对话</span>
        </div>
        <div className="uaw-sq-head-actions">
          {cleanQuote && onQuoteToComposer && (
            <button
              type="button"
              className="uaw-sq-head-btn"
              data-uaw-sq-quote-main=""
              title="将此引用片段转入主输入框"
              onClick={() => {
                onQuoteToComposer({ text: cleanQuote, turnId, source: 'side-question' })
                if (!isDocked) onClose?.()
              }}
            >
              <QuoteIcon size={12} />
              <span>引用到主对话</span>
            </button>
          )}
          {messages.length > 0 && !busy && (
            <button
              type="button"
              className="uaw-sq-head-btn"
              onClick={() => setMessages([])}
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

      {cleanQuote && (
        <div className={'uaw-sq-quote' + (quoteExpanded ? ' is-expanded' : '')} data-uaw-sq-quote="">
          <div className="uaw-sq-quote-bar">
            <span className="uaw-sq-quote-label">
              <QuoteIcon size={11} />
              <span>选中片段</span>
            </span>
            <div className="uaw-sq-quote-acts">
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

      <div className="uaw-sq-body" ref={bodyRef}>
        {messages.length === 0 ? (
          <div className="uaw-sq-empty">
            <p>
              {cleanQuote
                ? '针对选中片段快速提问，回答不会影响主会话上下文。'
                : `随时针对当前对话发起侧边追问，回答不会写入主会话；也可在左侧对话选中片段后按 ${MOD_KEY_LABEL}E 带入上下文。`}
            </p>
            <div className="uaw-sq-starters">
              {starters.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  className="uaw-sq-starter"
                  data-uaw-sq-starter={starter}
                  onClick={() => void sendQuestion(starter)}
                >
                  {starter}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="uaw-sq-messages">
            {messages.map((m) =>
              m.role === 'user' ? (
                <div key={m.id} className="uaw-sq-msg is-user">
                  <div className="uaw-sq-user-bubble">{m.text}</div>
                </div>
              ) : (
                <div key={m.id} className="uaw-sq-msg is-assistant">
                  {m.error ? (
                    <div className="uaw-sq-error" role="alert">
                      {m.error}
                    </div>
                  ) : m.text ? (
                    <UawMarkdown text={m.text} streaming={Boolean(m.streaming)} onOpenFile={onOpenFile} />
                  ) : (
                    <div className="uaw-sq-thinking">
                      <span className="uaw-spin-xs" />
                      <span>正在思考回答…</span>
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
                      {m.durationMs != null && (
                        <span className="uaw-sq-foot-meta">{formatDuration(m.durationMs)}</span>
                      )}
                    </div>
                  )}
                </div>
              ),
            )}
          </div>
        )}
      </div>

      <div className="uaw-sq-composer">
        <textarea
          ref={inputRef}
          className="uaw-sq-input"
          data-uaw-sq-input=""
          rows={1}
          value={draft}
          disabled={busy}
          placeholder={
            cleanQuote
              ? '针对选中内容追问… (Enter 发送，Esc 关闭)'
              : '针对当前对话追问… (Enter 发送，Esc 关闭)'
          }
          onChange={(e) => setDraft(e.target.value)}
          onCompositionStart={ime.onCompositionStart}
          onCompositionUpdate={ime.onCompositionUpdate}
          onCompositionEnd={ime.onCompositionEnd}
          onBlur={ime.reset}
          onKeyDown={(e) => {
            if (ime.shouldIgnoreKeyDown(e)) return
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void sendQuestion(draft)
            }
          }}
        />
        {busy ? (
          <button
            type="button"
            className="uaw-sq-send is-stop"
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
            className="uaw-sq-send"
            data-uaw-sq-send=""
            aria-label="发送 Side Question"
            title="发送 (Enter)"
            disabled={!draft.trim()}
            onClick={() => void sendQuestion(draft)}
          >
            <ArrowUpIcon size={14} />
          </button>
        )}
      </div>
    </aside>
  )
}
