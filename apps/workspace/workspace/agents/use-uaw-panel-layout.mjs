/**
 * Panel layout hook for UnifiedAgentWorkspace:
 * - Resizable left sidebar (210px–460px, persisted) & mobile drawer auto-close
 * - Resizable right Inspector drawer (340px–full focusMode, persisted) & expand/focus toggles
 * - Live container width observation so inspector clamping, drag resize, and focus-snap
 *   share one exact minimum left-column width (accounting for open left sidebar & macOS inset)
 * - Shared timeline detail verbosity mode (`detailMode`) synced across windows
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  readSharedDetailMode,
  subscribeSharedDetailMode,
  writeSharedDetailMode,
} from '../../agent-chat-window/contract.mjs'
import {
  computeInspectorResizeOutcome,
  computeMinPrimaryColumnWidth,
  INSPECTOR_WIDE_THRESHOLD,
  normalizeOpenOptionalTabs,
  OPTIONAL_INSPECTOR_TABS,
  PINNED_INSPECTOR_TABS,
  resolveNextTabAfterClose,
} from './uaw-inspector-helpers.mjs'

export const SIDEBAR_WIDTH_KEY = 'uaw.sidebar.width.v1'
export const INSPECTOR_WIDTH_KEY = 'uaw.inspector.width.v1'
export const INSPECTOR_TAB_KEY = 'uaw.inspector.tab.v1'
export const INSPECTOR_OPEN_TABS_KEY = 'uaw.inspector.openTabs.v1'
export const DEFAULT_SIDEBAR_WIDTH = 272
export const MIN_SIDEBAR_WIDTH = 210
export const MAX_SIDEBAR_WIDTH = 460
export const DEFAULT_INSPECTOR_WIDTH = 420
export const EXPANDED_INSPECTOR_WIDTH = 780
export const MIN_INSPECTOR_WIDTH = 340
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

function readStoredOpenOptionalTabs(initialTab) {
  try {
    const raw = localStorage.getItem(INSPECTOR_OPEN_TABS_KEY)
    if (raw !== null) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        return normalizeOpenOptionalTabs(parsed, initialTab)
      }
    }
  } catch {
    // ignore
  }
  return normalizeOpenOptionalTabs([], initialTab)
}

function writeStoredInspectorTab(tab) {
  try {
    localStorage.setItem(INSPECTOR_TAB_KEY, tab)
  } catch {
    // ignore
  }
}

function writeStoredOpenOptionalTabs(tabs) {
  try {
    localStorage.setItem(INSPECTOR_OPEN_TABS_KEY, JSON.stringify(tabs))
  } catch {
    // ignore
  }
}

function isNativeMacChromeActive() {
  return typeof document !== 'undefined' && document.documentElement?.dataset?.nativeMacApp === '1'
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

  const [containerWidth, setContainerWidth] = useState(() =>
    typeof window === 'undefined' ? 1440 : window.innerWidth,
  )

  useEffect(() => {
    const el = bodyRef?.current
    const sync = () => {
      const w = el?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 1440)
      if (w > 0) setContainerWidth(Math.round(w))
    }
    sync()
    if (el && typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(sync)
      ro.observe(el)
      return () => ro.disconnect()
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', sync)
      return () => window.removeEventListener('resize', sync)
    }
    return undefined
  }, [bodyRef])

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
  const [openOptionalTabs, setOpenOptionalTabs] = useState(() => readStoredOpenOptionalTabs(inspectorTab))
  const inspectorTabRef = useRef(inspectorTab)
  inspectorTabRef.current = inspectorTab
  const openOptionalTabsRef = useRef(openOptionalTabs)
  openOptionalTabsRef.current = openOptionalTabs
  const [inspectorWidth, setInspectorWidth] = useState(() =>
    readStoredNumber(INSPECTOR_WIDTH_KEY, DEFAULT_INSPECTOR_WIDTH, MIN_INSPECTOR_WIDTH, MAX_INSPECTOR_WIDTH),
  )
  const [inspectorFocusMode, setInspectorFocusMode] = useState(false)
  const [resizingInspector, setResizingInspector] = useState(false)

  const handleInspectorTabChange = useCallback((nextTab) => {
    inspectorTabRef.current = nextTab
    setInspectorTab(nextTab)
    writeStoredInspectorTab(nextTab)
    if (OPTIONAL_INSPECTOR_TABS.includes(nextTab)) {
      const currentOpen = openOptionalTabsRef.current
      if (!currentOpen.includes(nextTab)) {
        const nextOpen = normalizeOpenOptionalTabs([...currentOpen, nextTab], nextTab)
        openOptionalTabsRef.current = nextOpen
        setOpenOptionalTabs(nextOpen)
        writeStoredOpenOptionalTabs(nextOpen)
      }
    }
  }, [])

  const addInspectorTab = useCallback(
    (tabId) => {
      if (OPTIONAL_INSPECTOR_TABS.includes(tabId) || PINNED_INSPECTOR_TABS.includes(tabId)) {
        handleInspectorTabChange(tabId)
      }
    },
    [handleInspectorTabChange],
  )

  const closeInspectorTab = useCallback((tabId) => {
    if (!OPTIONAL_INSPECTOR_TABS.includes(tabId)) return
    const currentOpen = openOptionalTabsRef.current
    const currentActive = inspectorTabRef.current
    const visibleTabs = [...PINNED_INSPECTOR_TABS, ...currentOpen]
    const nextOpen = currentOpen.filter((id) => id !== tabId)
    openOptionalTabsRef.current = nextOpen
    setOpenOptionalTabs(nextOpen)
    writeStoredOpenOptionalTabs(nextOpen)
    if (tabId === currentActive) {
      const nextActive = resolveNextTabAfterClose(visibleTabs, tabId, currentActive)
      inspectorTabRef.current = nextActive
      setInspectorTab(nextActive)
      writeStoredInspectorTab(nextActive)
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

  const getCurrentBounds = useCallback(() => {
    const totalWidth =
      bodyRef?.current?.clientWidth ||
      (typeof window !== 'undefined' ? window.innerWidth : containerWidth || 1440)
    const minPrimaryWidth = computeMinPrimaryColumnWidth({
      sidebarOpen,
      sidebarWidth,
      isNativeMac: isNativeMacChromeActive(),
    })
    const maxSplitWidth = Math.max(MIN_INSPECTOR_WIDTH, totalWidth - minPrimaryWidth)
    return { totalWidth, minPrimaryWidth, maxSplitWidth }
  }, [bodyRef, containerWidth, sidebarOpen, sidebarWidth])

  // Single clamped width shared by rendered CSS & drag origin (zero CSS/JS dead-zone)
  const minPrimaryNow = computeMinPrimaryColumnWidth({
    sidebarOpen,
    sidebarWidth,
    isNativeMac: isNativeMacChromeActive(),
  })
  const maxSplitWidthNow = Math.max(MIN_INSPECTOR_WIDTH, containerWidth - minPrimaryNow)
  const clampedInspectorWidth = Math.max(MIN_INSPECTOR_WIDTH, Math.min(inspectorWidth, maxSplitWidthNow))

  const startInspectorResize = useCallback(
    (event) => {
      event.preventDefault()
      const startX = event.clientX
      const { totalWidth, maxSplitWidth } = getCurrentBounds()
      const startWidth = inspectorFocusMode
        ? Math.max(maxSplitWidth, totalWidth - (sidebarOpen ? sidebarWidth + 6 : 0))
        : Math.min(inspectorWidth, maxSplitWidth)
      setResizingInspector(true)
      let latestWidth = Math.min(inspectorWidth, maxSplitWidth)
      let latestFocus = inspectorFocusMode

      const onMove = (e) => {
        const bounds = getCurrentBounds()
        const desired = startWidth + (startX - e.clientX)
        const outcome = computeInspectorResizeOutcome({
          desiredWidth: desired,
          availableBodyWidth: bounds.totalWidth,
          minWidth: MIN_INSPECTOR_WIDTH,
          minChatWidth: bounds.minPrimaryWidth,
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
    [inspectorWidth, inspectorFocusMode, getCurrentBounds, sidebarOpen, sidebarWidth],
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
    const { totalWidth, maxSplitWidth } = getCurrentBounds()
    const targetWide = Math.min(
      maxSplitWidth,
      Math.max(
        INSPECTOR_WIDE_THRESHOLD + 80,
        Math.min(Math.round(totalWidth * 0.56), EXPANDED_INSPECTOR_WIDTH),
      ),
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
      const effectiveCur = Math.min(cur, maxSplitWidth)
      const next = effectiveCur >= INSPECTOR_WIDE_THRESHOLD ? DEFAULT_INSPECTOR_WIDTH : targetWide
      try {
        localStorage.setItem(INSPECTOR_WIDTH_KEY, String(next))
      } catch {
        // ignore
      }
      return next
    })
  }, [inspectorFocusMode, getCurrentBounds])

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
    openOptionalTabs,
    addInspectorTab,
    closeInspectorTab,
    handleInspectorTabChange,
    inspectorWidth: clampedInspectorWidth,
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
