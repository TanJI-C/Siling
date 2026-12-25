/**
 * Panel layout hook for UnifiedAgentWorkspace:
 * - Resizable left sidebar (210px–460px, persisted) & mobile drawer auto-close
 * - Resizable right Inspector drawer (320px–full focusMode, persisted) & expand/focus toggles
 * - Shared timeline detail verbosity mode (`detailMode`) synced across windows
 */

import { useCallback, useEffect, useState } from 'react'
import {
  readSharedDetailMode,
  subscribeSharedDetailMode,
  writeSharedDetailMode,
} from '../../agent-chat-window/contract.mjs'
import { computeInspectorResizeOutcome, INSPECTOR_WIDE_THRESHOLD } from './uaw-inspector-helpers.mjs'

export const SIDEBAR_WIDTH_KEY = 'uaw.sidebar.width.v1'
export const INSPECTOR_WIDTH_KEY = 'uaw.inspector.width.v1'
export const INSPECTOR_TAB_KEY = 'uaw.inspector.tab.v1'
export const DEFAULT_SIDEBAR_WIDTH = 272
export const MIN_SIDEBAR_WIDTH = 210
export const MAX_SIDEBAR_WIDTH = 460
export const DEFAULT_INSPECTOR_WIDTH = 400
export const EXPANDED_INSPECTOR_WIDTH = 780
export const MIN_INSPECTOR_WIDTH = 320
export const MAX_INSPECTOR_WIDTH = 2400

function readStoredNumber(key, fallback, min, max) {
  try {
    const val = Number(localStorage.getItem(key))
    if (Number.isFinite(val) && val >= min && val <= max) return val
  } catch {
    // ignore
  }
  return fallback
}

function readStoredInspectorTab() {
  try {
    const saved = localStorage.getItem(INSPECTOR_TAB_KEY)
    if (
      saved === 'git' ||
      saved === 'files' ||
      saved === 'terminal' ||
      saved === 'artifacts' ||
      saved === 'side-question'
    ) {
      return saved
    }
  } catch {
    // ignore
  }
  return 'git'
}

export function useUawPanelLayout({ bodyRef }) {
  // On mobile viewports (<= 768px), start with the sidebar drawer closed so the chat stage is full-width.
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window === 'undefined' ? true : window.innerWidth > 768,
  )
  const closeDrawerOnMobile = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth <= 768) {
      setSidebarOpen(false)
    }
  }, [])

  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readStoredNumber(SIDEBAR_WIDTH_KEY, DEFAULT_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH),
  )
  const [resizingSidebar, setResizingSidebar] = useState(false)

  const [detailMode, setDetailMode] = useState(() => readSharedDetailMode())
  const updateDetailMode = useCallback((nextMode) => {
    const clean = writeSharedDetailMode(nextMode)
    setDetailMode(clean)
  }, [])
  useEffect(() => subscribeSharedDetailMode(setDetailMode), [])

  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [inspectorTab, setInspectorTab] = useState(() => readStoredInspectorTab())
  const [inspectorWidth, setInspectorWidth] = useState(() =>
    readStoredNumber(INSPECTOR_WIDTH_KEY, DEFAULT_INSPECTOR_WIDTH, MIN_INSPECTOR_WIDTH, MAX_INSPECTOR_WIDTH),
  )
  const [inspectorFocusMode, setInspectorFocusMode] = useState(false)
  const [resizingInspector, setResizingInspector] = useState(false)

  const handleInspectorTabChange = useCallback((nextTab) => {
    setInspectorTab(nextTab)
    try {
      localStorage.setItem(INSPECTOR_TAB_KEY, nextTab)
    } catch {
      // ignore
    }
  }, [])

  const startSidebarResize = useCallback(
    (event) => {
      event.preventDefault()
      const startX = event.clientX
      const startWidth = sidebarWidth
      setResizingSidebar(true)
      let latest = startWidth

      const onMove = (e) => {
        latest = Math.round(
          Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, startWidth + (e.clientX - startX))),
        )
        setSidebarWidth(latest)
      }
      const onUp = () => {
        setResizingSidebar(false)
        try {
          localStorage.setItem(SIDEBAR_WIDTH_KEY, String(latest))
        } catch {
          // ignore
        }
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [sidebarWidth],
  )

  const resetSidebarWidth = useCallback(() => {
    setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(DEFAULT_SIDEBAR_WIDTH))
    } catch {
      // ignore
    }
  }, [])

  const getAvailableInspectorArea = useCallback(() => {
    const bodyWidth =
      bodyRef?.current?.clientWidth ||
      (typeof window !== 'undefined' ? window.innerWidth : 1440)
    const leftUsed = sidebarOpen ? sidebarWidth + 6 : 0
    return Math.max(480, bodyWidth - leftUsed)
  }, [bodyRef, sidebarOpen, sidebarWidth])

  const startInspectorResize = useCallback(
    (event) => {
      event.preventDefault()
      const startX = event.clientX
      const avail = getAvailableInspectorArea()
      const startWidth = inspectorFocusMode ? avail : Math.min(inspectorWidth, avail)
      setResizingInspector(true)
      let latestWidth = inspectorWidth
      let latestFocus = inspectorFocusMode

      const onMove = (e) => {
        const curAvail = getAvailableInspectorArea()
        const desired = startWidth + (startX - e.clientX)
        const outcome = computeInspectorResizeOutcome({
          desiredWidth: desired,
          availableBodyWidth: curAvail,
          minWidth: MIN_INSPECTOR_WIDTH,
        })
        latestFocus = outcome.focusMode
        if (outcome.focusMode) {
          setInspectorFocusMode(true)
        } else {
          latestWidth = outcome.width
          setInspectorFocusMode(false)
          setInspectorWidth(outcome.width)
        }
      }
      const onUp = () => {
        setResizingInspector(false)
        if (!latestFocus) {
          try {
            localStorage.setItem(INSPECTOR_WIDTH_KEY, String(latestWidth))
          } catch {
            // ignore
          }
        }
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [inspectorWidth, inspectorFocusMode, getAvailableInspectorArea],
  )

  const resetInspectorWidth = useCallback(() => {
    setInspectorFocusMode(false)
    setInspectorWidth(DEFAULT_INSPECTOR_WIDTH)
    try {
      localStorage.setItem(INSPECTOR_WIDTH_KEY, String(DEFAULT_INSPECTOR_WIDTH))
    } catch {
      // ignore
    }
  }, [])

  const handleToggleInspectorExpand = useCallback(() => {
    const avail = getAvailableInspectorArea()
    const targetWide = Math.max(
      INSPECTOR_WIDE_THRESHOLD + 80,
      Math.min(Math.round(avail * 0.64), Math.max(EXPANDED_INSPECTOR_WIDTH, avail - 300)),
    )
    if (inspectorFocusMode) {
      setInspectorFocusMode(false)
      setInspectorWidth(targetWide)
      try {
        localStorage.setItem(INSPECTOR_WIDTH_KEY, String(targetWide))
      } catch {
        // ignore
      }
      return
    }
    setInspectorWidth((cur) => {
      const next = cur >= INSPECTOR_WIDE_THRESHOLD ? DEFAULT_INSPECTOR_WIDTH : targetWide
      try {
        localStorage.setItem(INSPECTOR_WIDTH_KEY, String(next))
      } catch {
        // ignore
      }
      return next
    })
  }, [inspectorFocusMode, getAvailableInspectorArea])

  const handleToggleInspectorFocus = useCallback(() => {
    setInspectorOpen(true)
    setInspectorFocusMode((v) => !v)
  }, [])

  return {
    sidebarOpen,
    setSidebarOpen,
    closeDrawerOnMobile,
    sidebarWidth,
    setSidebarWidth,
    resizingSidebar,
    startSidebarResize,
    resetSidebarWidth,
    detailMode,
    updateDetailMode,
    inspectorOpen,
    setInspectorOpen,
    inspectorTab,
    setInspectorTab,
    handleInspectorTabChange,
    inspectorWidth,
    setInspectorWidth,
    inspectorFocusMode,
    setInspectorFocusMode,
    resizingInspector,
    startInspectorResize,
    resetInspectorWidth,
    handleToggleInspectorExpand,
    handleToggleInspectorFocus,
  }
}
