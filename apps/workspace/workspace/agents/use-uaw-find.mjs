/**
 * Reusable In-Chat Keyword Find Hook (`⌘F` / `Ctrl+F`) for ALL Siling chat surfaces.
 *
 * Powers `UawFindBar` + CSS Custom Highlights (`::highlight(uaw-find-match)`)
 * identically across:
 * - Main Agent Base (`uaw-workspace.jsx`, with custom Inspector vs Stage routing)
 * - Floating / Docked Agent Chat Window (`chat-session-view.jsx`, scoped to window focus)
 * - Standalone Quick Chat (`quick-chat-view.jsx`, full-window shortcut)
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  applyCssHighlights,
  clearCssHighlights,
  computeNextMatchIndex,
  findTextRangesInContainer,
  normalizeFindQuery,
  scrollRangeIntoView,
} from './uaw-find.mjs'

function defaultHasBlockingModal() {
  if (typeof document === 'undefined') return false
  return Boolean(
    document.querySelector(
      '.uaw-modal-backdrop, .siling-settings-backdrop, .uaw-img-lightbox, dialog[open], [role="dialog"][aria-modal="true"]',
    ),
  )
}

export function useUawFind({
  containerRef,
  active = true,
  scopeKey = '',
  contentDeps = [],
  isBlocked = null,
  enableShortcut = false,
  shortcutScopeRef = null,
} = {}) {
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findCaseSensitive, setFindCaseSensitive] = useState(false)
  const [findFocusNonce, setFindFocusNonce] = useState(0)
  const [findStats, setFindStats] = useState({ activeIndex: -1, totalCount: 0, capped: false })

  const findRangesRef = useRef([])
  const findActiveIndexRef = useRef(-1)
  const findShouldScrollRef = useRef(false)
  const findScanKeyRef = useRef('')
  const findRestoreFocusRef = useRef(null)
  const isBlockedRef = useRef(isBlocked)
  isBlockedRef.current = isBlocked

  const activeFindQuery = findOpen && active ? normalizeFindQuery(findQuery) : ''

  const checkBlocked = useCallback(() => {
    if (typeof isBlockedRef.current === 'function' && isBlockedRef.current()) return true
    return defaultHasBlockingModal()
  }, [])

  const openFindBar = useCallback(() => {
    if (!findOpen && typeof document !== 'undefined') {
      const activeEl = document.activeElement
      findRestoreFocusRef.current = activeEl instanceof HTMLElement ? activeEl : null
    }
    const containerEl = containerRef?.current
    if (typeof window !== 'undefined' && containerEl) {
      const sel = window.getSelection?.()
      const rawSel = sel && !sel.isCollapsed ? String(sel.toString() || '').trim() : ''
      if (rawSel && rawSel.length <= 120 && !/[\r\n]/.test(rawSel)) {
        const anchorNode = sel.anchorNode
        const anchorEl = anchorNode?.nodeType === 1 ? anchorNode : anchorNode?.parentElement
        if (
          anchorEl &&
          containerEl.contains(anchorEl) &&
          !anchorEl.closest('[data-uaw-find-bar], .uaw-stage-composer, .acw-composer-dock, .qchat-composer-dock, textarea, input')
        ) {
          setFindQuery(rawSel)
        }
      }
    }
    findShouldScrollRef.current = true
    setFindOpen(true)
    setFindFocusNonce((n) => n + 1)
  }, [findOpen, containerRef])

  const closeFindBar = useCallback(() => {
    setFindOpen(false)
    findRangesRef.current = []
    findActiveIndexRef.current = -1
    findShouldScrollRef.current = false
    findScanKeyRef.current = ''
    setFindStats({ activeIndex: -1, totalCount: 0, capped: false })
    clearCssHighlights()
    const prevEl = findRestoreFocusRef.current
    findRestoreFocusRef.current = null
    if (prevEl && prevEl.isConnected && typeof prevEl.focus === 'function') {
      try {
        prevEl.focus({ preventScroll: true })
      } catch {
        prevEl.focus()
      }
    }
  }, [])

  const toggleFindBar = useCallback(() => {
    if (findOpen) closeFindBar()
    else openFindBar()
  }, [findOpen, closeFindBar, openFindBar])

  const handleFindQueryChange = useCallback((nextVal) => {
    findShouldScrollRef.current = true
    setFindQuery(nextVal)
  }, [])

  const handleToggleFindCase = useCallback(() => {
    findShouldScrollRef.current = true
    setFindCaseSensitive((v) => !v)
  }, [])

  const stepFindMatch = useCallback(
    (delta) => {
      const ranges = findRangesRef.current
      if (!ranges.length) return
      const nextIdx = computeNextMatchIndex(findActiveIndexRef.current, ranges.length, delta)
      findActiveIndexRef.current = nextIdx
      setFindStats((prev) => (prev.activeIndex === nextIdx ? prev : { ...prev, activeIndex: nextIdx }))
      applyCssHighlights(ranges, nextIdx)
      if (nextIdx >= 0 && ranges[nextIdx]) {
        scrollRangeIntoView(ranges[nextIdx], containerRef?.current || null)
      }
    },
    [containerRef],
  )

  const scanMatches = useCallback(
    ({ resetIndex = false, scrollToActive = false } = {}) => {
      const containerEl = containerRef?.current
      if (!findOpen || !active || !containerEl || !activeFindQuery) {
        findRangesRef.current = []
        findActiveIndexRef.current = -1
        setFindStats((prev) =>
          prev.totalCount === 0 && prev.activeIndex === -1 && !prev.capped
            ? prev
            : { activeIndex: -1, totalCount: 0, capped: false },
        )
        clearCssHighlights()
        return
      }

      const { ranges, totalCount, capped } = findTextRangesInContainer(containerEl, activeFindQuery, {
        caseSensitive: findCaseSensitive,
      })
      findRangesRef.current = ranges

      let nextIdx = -1
      if (ranges.length > 0) {
        if (resetIndex || findActiveIndexRef.current < 0) {
          nextIdx = 0
        } else {
          nextIdx = Math.min(findActiveIndexRef.current, ranges.length - 1)
        }
      }
      findActiveIndexRef.current = nextIdx
      setFindStats((prev) =>
        prev.activeIndex === nextIdx && prev.totalCount === totalCount && prev.capped === capped
          ? prev
          : { activeIndex: nextIdx, totalCount, capped },
      )
      applyCssHighlights(ranges, nextIdx)

      if (scrollToActive && nextIdx >= 0 && ranges[nextIdx]) {
        scrollRangeIntoView(ranges[nextIdx], containerEl)
      }
    },
    [findOpen, active, activeFindQuery, findCaseSensitive, containerRef],
  )

  const depsSignature = Array.isArray(contentDeps) ? contentDeps : []
  useEffect(() => {
    if (!active || !findOpen) {
      clearCssHighlights()
      if (!findOpen) {
        findRangesRef.current = []
        findActiveIndexRef.current = -1
        findScanKeyRef.current = ''
      }
      return undefined
    }

    const scanKey = `${scopeKey}|${activeFindQuery}|${findCaseSensitive ? '1' : '0'}`
    const scanKeyChanged = scanKey !== findScanKeyRef.current
    const shouldScroll = scanKeyChanged || findShouldScrollRef.current
    findScanKeyRef.current = scanKey

    scanMatches({
      resetIndex: scanKeyChanged,
      scrollToActive: shouldScroll,
    })

    if (findRangesRef.current.length > 0 || !activeFindQuery) {
      findShouldScrollRef.current = false
    }
    return undefined
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, findOpen, activeFindQuery, findCaseSensitive, scopeKey, scanMatches, ...depsSignature])

  useEffect(() => {
    const containerEl = containerRef?.current
    if (!active || !findOpen || !activeFindQuery || !containerEl || typeof MutationObserver === 'undefined') {
      return undefined
    }
    let timer = null
    const observer = new MutationObserver((mutations) => {
      const relevant = mutations.some((m) => {
        const targetEl = m.target?.nodeType === 1 ? m.target : m.target?.parentElement
        return !targetEl?.closest?.('[data-uaw-find-bar]')
      })
      if (!relevant) return
      clearTimeout(timer)
      timer = setTimeout(() => {
        scanMatches({ resetIndex: false, scrollToActive: false })
      }, 80)
    })
    observer.observe(containerEl, { childList: true, subtree: true, characterData: true })
    return () => {
      clearTimeout(timer)
      observer.disconnect()
    }
  }, [active, findOpen, activeFindQuery, scanMatches, containerRef])

  useEffect(() => () => clearCssHighlights(), [])

  // Optional built-in scoped keyboard shortcut (`⌘F` / `Ctrl+F`, `⌘G` / `F3`, `Esc`)
  useEffect(() => {
    if (!enableShortcut || !active) return undefined
    const onKeyDown = (e) => {
      if (e.defaultPrevented) return
      const keyLower = String(e.key || '').toLowerCase()
      const scopeEl = shortcutScopeRef?.current || null
      if (scopeEl) {
        const targetEl = e.target?.nodeType === 1 ? e.target : e.target?.parentElement
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null
        const insideTarget = Boolean(targetEl && scopeEl.contains(targetEl))
        const insideActive = Boolean(activeEl && scopeEl.contains(activeEl))
        if (!insideTarget && !insideActive && !findOpen) return
      }

      const isFindShortcut = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && keyLower === 'f'
      if (isFindShortcut) {
        if (checkBlocked()) return
        e.preventDefault()
        e.stopPropagation()
        openFindBar()
        return
      }

      if (!findOpen) return

      const isStepShortcut =
        ((e.metaKey || e.ctrlKey) && !e.altKey && keyLower === 'g') ||
        (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === 'F3')
      if (isStepShortcut) {
        if (checkBlocked()) return
        e.preventDefault()
        stepFindMatch(e.shiftKey ? -1 : 1)
        return
      }

      if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (checkBlocked()) return
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null
        if (
          activeEl &&
          !activeEl.closest?.('[data-uaw-find-bar]') &&
          activeEl.closest?.('.uaw-msg-user.is-editing, .uaw-sq-panel, .uaw-menu-pop')
        ) {
          return
        }
        e.preventDefault()
        e.stopPropagation()
        closeFindBar()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enableShortcut, active, shortcutScopeRef, findOpen, checkBlocked, openFindBar, closeFindBar, stepFindMatch])

  return {
    findOpen,
    findQuery,
    findCaseSensitive,
    findStats,
    findFocusNonce,
    activeFindQuery,
    openFindBar,
    closeFindBar,
    toggleFindBar,
    handleFindQueryChange,
    handleToggleFindCase,
    stepFindMatch,
    findBarProps: {
      open: findOpen && active,
      query: findQuery,
      caseSensitive: findCaseSensitive,
      activeIndex: findStats.activeIndex,
      totalCount: findStats.totalCount,
      capped: findStats.capped,
      focusNonce: findFocusNonce,
      onQueryChange: handleFindQueryChange,
      onToggleCaseSensitive: handleToggleFindCase,
      onPrev: () => stepFindMatch(-1),
      onNext: () => stepFindMatch(1),
      onClose: closeFindBar,
    },
  }
}
