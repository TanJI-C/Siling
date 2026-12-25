/**
 * Reusable Floating / Docked / Minimizable / Snap-to-Dock Window Frame
 * with Attached Left Session Sub-Window.
 *
 * Shared across ALL extra workspaces (`Library`, `个人管家`, `邮件`, etc.):
 * - `open`, `mode`, `dockWidth`, `floatRect`, and `drawerOpen` live in ONE
 *   module-level shared singleton + localStorage so switching workspaces
 *   preserves the EXACT same window size, position, mode, and docked width.
 * - Opening the session list attaches a dedicated 268px sub-window to the LEFT
 *   edge of the Agent Chat window without shrinking or shifting the main chat pane.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ACW_DOCK_WIDTH_KEY, ACW_FLOAT_RECT_KEY } from './contract.mjs'

const MIN_DOCK = 320
const MAX_DOCK = 960
const MIN_FLOAT_W = 380
const MIN_FLOAT_H = 440
const FLOAT_GAP = 10
const SNAP_EDGE = 20
const KEY_STEP = 16
const SUBWIN_W = 284
const SUBWIN_GAP = 8
const EDGE_RESIZE = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se']

const clamp = (value, low, high) => Math.min(Math.max(value, low), high)

const readStoredDockWidth = () => {
  try {
    const raw = localStorage.getItem(ACW_DOCK_WIDTH_KEY) || localStorage.getItem('siling.chatWidth')
    const n = Number(raw)
    if (Number.isFinite(n) && n >= MIN_DOCK) return clamp(n, MIN_DOCK, MAX_DOCK)
  } catch {}
  return 440
}

const readStoredFloatRect = () => {
  try {
    const raw = localStorage.getItem(ACW_FLOAT_RECT_KEY) || localStorage.getItem('siling.chatFloatRect')
    const parsed = JSON.parse(raw || 'null')
    if (parsed && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(parsed[k]))) {
      return parsed
    }
  } catch {}
  return null
}

// Module-level shared window geometry, visibility & left-subwindow state across ALL workspaces
// (Library <-> 个人管家 <-> 邮件 <-> Agent 工作台).
let sharedState = {
  open: null, // boolean | null
  mode: null, // 'floating' | 'docked' | 'maximized' | null
  restoreMode: 'floating',
  dockWidth: readStoredDockWidth(),
  floatRect: readStoredFloatRect(),
  drawerOpen: false,
}

const stateListeners = new Set()
function notifyWindowState() {
  const copy = { ...sharedState }
  for (const fn of stateListeners) {
    try { fn(copy) } catch {}
  }
}

export function useChatWindowLayout({ defaultOpen = false, defaultMode = 'floating' } = {}) {
  const [snap, setSnap] = useState(() => ({
    open: sharedState.open === null ? defaultOpen : sharedState.open,
    mode: sharedState.mode === null ? defaultMode : sharedState.mode,
    dockWidth: sharedState.dockWidth,
    floatRect: sharedState.floatRect,
    drawerOpen: sharedState.drawerOpen,
  }))

  useEffect(() => {
    const listener = (next) => {
      setSnap({
        open: next.open === null ? defaultOpen : next.open,
        mode: next.mode === null ? defaultMode : next.mode,
        dockWidth: next.dockWidth,
        floatRect: next.floatRect,
        drawerOpen: next.drawerOpen,
      })
    }
    stateListeners.add(listener)
    // Sync immediately in case another workspace mutated sharedState before mount
    listener(sharedState)
    return () => stateListeners.delete(listener)
  }, [defaultOpen, defaultMode])

  const open = sharedState.open === null ? defaultOpen : snap.open
  const mode = sharedState.mode === null ? defaultMode : snap.mode
  const dockWidth = snap.dockWidth
  const floatRect = snap.floatRect
  const drawerOpen = Boolean(snap.drawerOpen)

  const setOpen = useCallback((nextOrFn) => {
    const cur = sharedState.open === null ? defaultOpen : sharedState.open
    const next = typeof nextOrFn === 'function' ? nextOrFn(cur) : Boolean(nextOrFn)
    sharedState = {
      ...sharedState,
      open: next,
      drawerOpen: next ? sharedState.drawerOpen : false,
    }
    notifyWindowState()
  }, [defaultOpen])

  const setDrawerOpen = useCallback((nextOrFn) => {
    const cur = Boolean(sharedState.drawerOpen)
    const next = typeof nextOrFn === 'function' ? nextOrFn(cur) : Boolean(nextOrFn)
    sharedState = { ...sharedState, drawerOpen: next }
    notifyWindowState()
  }, [])

  const toggleDrawer = useCallback(() => {
    sharedState = { ...sharedState, drawerOpen: !sharedState.drawerOpen }
    notifyWindowState()
  }, [])

  const setMode = useCallback((nextOrFn) => {
    const cur = sharedState.mode === null ? defaultMode : sharedState.mode
    const next = typeof nextOrFn === 'function' ? nextOrFn(cur) : nextOrFn
    if (next !== 'maximized') {
      sharedState = { ...sharedState, mode: next, restoreMode: next }
    } else {
      const prevNonMax = cur === 'maximized' ? sharedState.restoreMode : cur
      sharedState = { ...sharedState, mode: next, restoreMode: prevNonMax }
    }
    notifyWindowState()
  }, [defaultMode])

  const setDockWidth = useCallback((w) => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1440
    const dynamicMax = Math.max(MIN_DOCK, Math.min(MAX_DOCK, Math.floor(vw * 0.65)))
    const clamped = clamp(Math.round(w), MIN_DOCK, dynamicMax)
    sharedState = { ...sharedState, dockWidth: clamped }
    try {
      localStorage.setItem(ACW_DOCK_WIDTH_KEY, String(clamped))
    } catch {}
    notifyWindowState()
  }, [])

  const setFloatRect = useCallback((rect, { persist = true, lockFloating = false } = {}) => {
    sharedState = {
      ...sharedState,
      floatRect: rect,
      ...(lockFloating && sharedState.mode === null ? { mode: 'floating', restoreMode: 'floating' } : {}),
    }
    if (persist && rect) {
      try {
        localStorage.setItem(ACW_FLOAT_RECT_KEY, JSON.stringify(rect))
      } catch {}
    }
    notifyWindowState()
  }, [])

  const toggleMaximize = useCallback(() => {
    const cur = sharedState.mode === null ? defaultMode : sharedState.mode
    if (cur === 'maximized') {
      setMode(sharedState.restoreMode || 'floating')
    } else {
      sharedState = { ...sharedState, restoreMode: cur, mode: 'maximized' }
      notifyWindowState()
    }
  }, [defaultMode, setMode])

  const close = useCallback(() => setOpen(false), [setOpen])
  const show = useCallback(() => setOpen(true), [setOpen])
  const toggleDock = useCallback(() => {
    const cur = sharedState.mode === null ? defaultMode : sharedState.mode
    setMode(cur === 'docked' ? 'floating' : 'docked')
  }, [defaultMode, setMode])

  return {
    open,
    mode,
    dockWidth,
    floatRect,
    drawerOpen,
    docked: open && mode === 'docked',
    setOpen,
    setMode,
    setDockWidth,
    setFloatRect,
    setDrawerOpen,
    toggleDrawer,
    toggleMaximize,
    toggleDock,
    show,
    close,
  }
}

function defaultFloatRect(box) {
  const width = clamp(Math.round(box.width * 0.36), 420, 540)
  const height = clamp(Math.round(box.height * 0.74), 480, 740)
  return {
    x: Math.max(FLOAT_GAP, box.width - width - 18),
    y: Math.max(54, box.height - height - 18),
    width,
    height,
  }
}

function clampFloatRect(rect, box) {
  if (!box.width || !box.height) return rect
  const maxW = Math.max(MIN_FLOAT_W, box.width - FLOAT_GAP * 2)
  const maxH = Math.max(MIN_FLOAT_H, box.height - 54 - FLOAT_GAP)
  const width = clamp(Math.round(rect.width), Math.min(MIN_FLOAT_W, maxW), maxW)
  const height = clamp(Math.round(rect.height), Math.min(MIN_FLOAT_H, maxH), maxH)
  const x = clamp(Math.round(rect.x), FLOAT_GAP, Math.max(FLOAT_GAP, box.width - width - FLOAT_GAP))
  const y = clamp(Math.round(rect.y), 50, Math.max(50, box.height - height - FLOAT_GAP))
  return { x, y, width, height }
}

function resizeFloatRect(start, edge, dx, dy, box) {
  let { x, y, width, height } = start
  const maxW = Math.max(MIN_FLOAT_W, box.width - FLOAT_GAP * 2)
  const maxH = Math.max(MIN_FLOAT_H, box.height - 54 - FLOAT_GAP)
  if (edge.includes('e')) width = clamp(start.width + dx, MIN_FLOAT_W, Math.min(maxW, box.width - start.x - FLOAT_GAP))
  if (edge.includes('s')) height = clamp(start.height + dy, MIN_FLOAT_H, Math.min(maxH, box.height - start.y - FLOAT_GAP))
  if (edge.includes('w')) {
    const right = start.x + start.width
    const nextX = clamp(start.x + dx, FLOAT_GAP, right - MIN_FLOAT_W)
    x = nextX
    width = right - nextX
  }
  if (edge.includes('n')) {
    const bottom = start.y + start.height
    const nextY = clamp(start.y + dy, 50, bottom - MIN_FLOAT_H)
    y = nextY
    height = bottom - nextY
  }
  return clampFloatRect({ x, y, width, height }, box)
}

function DockIcon({ docked }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="currentColor" strokeWidth="1.4" />
      {docked ? (
        <path d="M9.5 6.5 6.5 8l3 1.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      ) : (
        <path d="M10.2 3v10" stroke="currentColor" strokeWidth="1.4" />
      )}
    </svg>
  )
}

function MinimizeIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3.5 11h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

function MaximizeIcon({ maximized }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      {maximized ? (
        <>
          <rect x="2.5" y="5" width="8" height="8" rx="1.4" stroke="currentColor" strokeWidth="1.4" />
          <path d="M5.5 5V3.5A1 1 0 0 1 6.5 2.5h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H11" stroke="currentColor" strokeWidth="1.4" />
        </>
      ) : (
        <rect x="3" y="3" width="10" height="10" rx="1.6" stroke="currentColor" strokeWidth="1.4" />
      )}
    </svg>
  )
}

export function WindowFrame({
  hostRef,
  layout,
  workspaceId = 'library',
  titleLabel = 'Agent 助手',
  running = false,
  badgeText = '',
  leading = null,
  tabs = null,
  headerActions = null,
  drawerOpen = false,
  drawer = null,
  children,
}) {
  const [snapPreview, setSnapPreview] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [resizingDock, setResizingDock] = useState(false)
  const dragBtnRef = useRef(null)
  const rectRef = useRef(layout.floatRect)
  rectRef.current = layout.floatRect

  const getHostBox = useCallback(() => {
    const el = hostRef?.current
    if (el) {
      const r = el.getBoundingClientRect()
      if (r.width > 120 && r.height > 120) return r
    }
    return {
      left: 0,
      top: 0,
      right: window.innerWidth,
      bottom: window.innerHeight,
      width: window.innerWidth,
      height: window.innerHeight,
    }
  }, [hostRef])

  const commitFloatRect = useCallback(
    (next, persist = true) => {
      const box = getHostBox()
      const clamped = clampFloatRect(next, box)
      layout.setFloatRect(clamped, { persist, lockFloating: persist })
      return clamped
    },
    [getHostBox, layout.setFloatRect],
  )

  useEffect(() => {
    const ensureRect = () => {
      const box = getHostBox()
      const base = rectRef.current || defaultFloatRect(box)
      const clamped = clampFloatRect(base, box)
      if (
        !rectRef.current ||
        clamped.x !== rectRef.current.x ||
        clamped.y !== rectRef.current.y ||
        clamped.width !== rectRef.current.width ||
        clamped.height !== rectRef.current.height
      ) {
        layout.setFloatRect(clamped, { persist: false })
      }
    }
    ensureRect()
    window.addEventListener('resize', ensureRect)
    return () => window.removeEventListener('resize', ensureRect)
  }, [getHostBox, layout.setFloatRect])

  const startFloatGesture = (edge, startEvent) => {
    if (startEvent.button !== 0) return
    if (edge === 'move' && startEvent.target.closest('button, input, select, textarea, a, [role="tab"]')) {
      return
    }
    startEvent.preventDefault()
    const box = getHostBox()
    const startX = startEvent.clientX
    const startY = startEvent.clientY

    // Detach from docked mode when dragging header leftward
    if (edge === 'move' && layout.mode === 'docked') {
      let detached = false
      const onMove = (e) => {
        const dx = e.clientX - startX
        if (!detached && dx <= -16) {
          detached = true
          const curW = clamp(rectRef.current?.width || layout.dockWidth || 440, MIN_FLOAT_W, 580)
          const curH = clamp(rectRef.current?.height || Math.round(box.height * 0.74), MIN_FLOAT_H, box.height - 72)
          const next = clampFloatRect(
            {
              x: e.clientX - box.left - Math.round(curW * 0.45),
              y: e.clientY - box.top - 22,
              width: curW,
              height: curH,
            },
            box,
          )
          layout.setFloatRect(next, { persist: false })
          layout.setMode('floating')
          setDragging(true)
        } else if (detached) {
          const cur = rectRef.current || defaultFloatRect(box)
          const next = clampFloatRect(
            {
              ...cur,
              x: e.clientX - box.left - Math.round(cur.width * 0.45),
              y: e.clientY - box.top - 22,
            },
            box,
          )
          layout.setFloatRect(next, { persist: false })
          setSnapPreview(next.x + next.width >= box.width - SNAP_EDGE)
        }
      }
      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        window.removeEventListener('blur', onUp)
        setDragging(false)
        if (detached) {
          const cur = rectRef.current
          if (cur && cur.x + cur.width >= box.width - SNAP_EDGE) {
            setSnapPreview(false)
            layout.setMode('docked')
          } else if (cur) {
            setSnapPreview(false)
            commitFloatRect(cur, true)
          }
        }
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
      window.addEventListener('blur', onUp)
      return
    }

    if (layout.mode !== 'floating') return
    const startRect = clampFloatRect(rectRef.current || defaultFloatRect(box), box)
    let latestRect = startRect
    let wantSnap = false
    setDragging(true)

    const onMove = (e) => {
      const dx = e.clientX - startX
      const dy = e.clientY - startY
      if (edge === 'move') {
        latestRect = clampFloatRect(
          { ...startRect, x: startRect.x + dx, y: startRect.y + dy },
          box,
        )
        layout.setFloatRect(latestRect, { persist: false })
        wantSnap =
          dx > 6 && (e.clientX >= box.right - SNAP_EDGE || latestRect.x + latestRect.width >= box.width - SNAP_EDGE)
        setSnapPreview(wantSnap)
      } else {
        latestRect = resizeFloatRect(startRect, edge, dx, dy, box)
        layout.setFloatRect(latestRect, { persist: false })
      }
    }

    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', onUp)
      setDragging(false)
      setSnapPreview(false)
      if (wantSnap) {
        layout.setMode('docked')
      } else {
        commitFloatRect(latestRect, true)
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    window.addEventListener('blur', onUp)
  }

  const startDockResize = (startEvent) => {
    if (startEvent.button !== 0 || layout.mode !== 'docked') return
    startEvent.preventDefault()
    const startX = startEvent.clientX
    const startW = layout.dockWidth
    setResizingDock(true)
    const onMove = (e) => {
      layout.setDockWidth(startW + (startX - e.clientX))
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', onUp)
      setResizingDock(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    window.addEventListener('blur', onUp)
  }

  const onDragKeyDown = (e) => {
    if (layout.mode !== 'floating') return
    const delta = {
      ArrowLeft: [-KEY_STEP, 0],
      ArrowRight: [KEY_STEP, 0],
      ArrowUp: [0, -KEY_STEP],
      ArrowDown: [0, KEY_STEP],
    }[e.key]
    if (!delta) return
    e.preventDefault()
    const box = getHostBox()
    const cur = clampFloatRect(rectRef.current || defaultFloatRect(box), box)
    commitFloatRect({ ...cur, x: cur.x + delta[0], y: cur.y + delta[1] }, true)
  }

  const vwNow = typeof window !== 'undefined' ? window.innerWidth : 1280
  const effectiveDockWidth = clamp(
    layout.dockWidth,
    MIN_DOCK,
    Math.max(MIN_DOCK, Math.min(MAX_DOCK, Math.floor(vwNow * 0.65))),
  )
  const resolvedRect = layout.floatRect || { x: 420, y: 80, width: 440, height: 600 }
  const styleVars =
    layout.mode === 'floating'
      ? {
          '--acw-x': `${resolvedRect.x}px`,
          '--acw-y': `${resolvedRect.y}px`,
          '--acw-w': `${resolvedRect.width}px`,
          '--acw-h': `${resolvedRect.height}px`,
        }
      : layout.mode === 'docked'
        ? { '--acw-dock-width': `${effectiveDockWidth}px` }
        : undefined

  // Attached left session sub-window geometry:
  // Keeps the main Agent Chat window size & position 100% unchanged while
  // attaching a dedicated sibling sub-window directly to its LEFT edge.
  const computeFloatSubwinStyle = () => {
    const leftRoom = resolvedRect.x - SUBWIN_GAP - FLOAT_GAP
    if (leftRoom >= SUBWIN_W) {
      return {
        left: `${resolvedRect.x - SUBWIN_W - SUBWIN_GAP}px`,
        top: `${resolvedRect.y}px`,
        width: `${SUBWIN_W}px`,
        height: `${resolvedRect.height}px`,
      }
    }
    if (leftRoom >= 210) {
      return {
        left: `${FLOAT_GAP}px`,
        top: `${resolvedRect.y}px`,
        width: `${Math.round(leftRoom)}px`,
        height: `${resolvedRect.height}px`,
      }
    }
    const maxSubW = Math.min(SUBWIN_W, Math.max(200, vwNow - FLOAT_GAP * 2))
    const rightLeft = Math.max(
      FLOAT_GAP,
      Math.min(vwNow - maxSubW - FLOAT_GAP, resolvedRect.x + resolvedRect.width + SUBWIN_GAP),
    )
    return {
      left: `${rightLeft}px`,
      top: `${resolvedRect.y}px`,
      width: `${maxSubW}px`,
      height: `${resolvedRect.height}px`,
    }
  }

  const sideSubwinStyle =
    layout.mode === 'floating'
      ? computeFloatSubwinStyle()
      : layout.mode === 'docked'
        ? {
            right: `${effectiveDockWidth + SUBWIN_GAP}px`,
            top: '52px',
            bottom: '12px',
            width: `${Math.min(SUBWIN_W, Math.max(200, vwNow - effectiveDockWidth - SUBWIN_GAP - FLOAT_GAP))}px`,
          }
        : undefined

  return (
    <>
      {snapPreview && (
        <div
          className="acw-snap-preview"
          style={{ width: `${effectiveDockWidth}px` }}
          aria-live="polite"
          data-acw-snap-preview=""
        >
          <span>松开以自动吸附停靠右侧</span>
        </div>
      )}

      {layout.docked && (
        <div
          className={'acw-dock-splitter' + (resizingDock ? ' is-dragging' : '')}
          style={{ right: `${effectiveDockWidth}px` }}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整右侧 Agent Chat 宽度"
          tabIndex={0}
          onPointerDown={startDockResize}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') {
              e.preventDefault()
              layout.setDockWidth(layout.dockWidth + 24)
            } else if (e.key === 'ArrowRight') {
              e.preventDefault()
              layout.setDockWidth(layout.dockWidth - 24)
            }
          }}
        />
      )}

      {/* Left Attached Session Sub-Window (floating & docked modes keep main chat window size untouched) */}
      {layout.open && drawerOpen && drawer && layout.mode !== 'maximized' && (
        <aside
          className={`acw-side-subwindow is-${layout.mode}`}
          style={sideSubwinStyle}
          aria-label={`${titleLabel}侧边会话子窗口`}
          data-acw-side-subwindow=""
          data-acw-workspace={workspaceId}
        >
          {drawer}
        </aside>
      )}

      <aside
        className={
          `acw-window is-${layout.mode}` +
          (dragging ? ' is-dragging' : '') +
          (drawerOpen ? ' is-drawer-open' : '')
        }
        style={styleVars}
        hidden={!layout.open}
        aria-label={titleLabel}
        data-acw-window=""
        data-acw-workspace={workspaceId}
        data-acw-mode={layout.mode}
      >
        <header
          className="acw-header"
          onPointerDown={(e) => startFloatGesture('move', e)}
          onDoubleClick={(e) => {
            if (e.target.closest('button, input, select, [role="tab"]')) return
            layout.toggleMaximize()
          }}
        >
          <div className="acw-header-left">
            {leading}
            <button
              ref={dragBtnRef}
              type="button"
              className="acw-drag-title"
              title="拖动移动窗口；拖至右侧自动吸附停靠；双击最大化"
              onKeyDown={onDragKeyDown}
              onClick={() => {}}
            >
              <span className={'acw-status-dot' + (running ? ' is-running' : '')} aria-hidden="true" />
              <span className="acw-title-text">{titleLabel}</span>
            </button>
          </div>

          <div className="acw-header-tabs">{tabs}</div>

          <div className="acw-header-controls">
            {headerActions}
            {layout.mode !== 'maximized' && (
              <button
                type="button"
                className="acw-icon-btn"
                data-acw-action="toggle-dock"
                title={layout.mode === 'docked' ? '切换为悬浮窗口' : '吸附停靠到右侧'}
                aria-label={layout.mode === 'docked' ? '切换为悬浮窗口' : '吸附停靠到右侧'}
                onClick={layout.toggleDock}
              >
                <DockIcon docked={layout.mode === 'docked'} />
              </button>
            )}
            <button
              type="button"
              className="acw-icon-btn"
              data-acw-action="maximize"
              title={layout.mode === 'maximized' ? '还原窗口大小' : '最大化窗口'}
              aria-label={layout.mode === 'maximized' ? '还原窗口大小' : '最大化窗口'}
              onClick={layout.toggleMaximize}
            >
              <MaximizeIcon maximized={layout.mode === 'maximized'} />
            </button>
            <button
              type="button"
              className="acw-icon-btn"
              data-acw-action="minimize"
              title="最小化到右下角"
              aria-label="最小化到右下角"
              onClick={layout.close}
            >
              <MinimizeIcon />
            </button>
          </div>
        </header>

        <div className={'acw-stage' + (layout.mode === 'maximized' && drawerOpen ? ' is-split' : '')}>
          {layout.mode === 'maximized' && drawerOpen && drawer && (
            <div className="acw-max-side-col" data-acw-side-subwindow="">
              {drawer}
            </div>
          )}
          <div className="acw-body">{children}</div>
        </div>

        {layout.mode === 'floating' &&
          EDGE_RESIZE.map((edge) =>
            edge === 'se' ? (
              <button
                key={edge}
                type="button"
                className={`acw-resize acw-resize-${edge}`}
                aria-label="调整悬浮窗口尺寸"
                onPointerDown={(e) => startFloatGesture(edge, e)}
                onKeyDown={(e) => {
                  const box = getHostBox()
                  const cur = clampFloatRect(rectRef.current || defaultFloatRect(box), box)
                  if (e.key === 'ArrowRight') {
                    e.preventDefault()
                    commitFloatRect({ ...cur, width: cur.width + KEY_STEP }, true)
                  } else if (e.key === 'ArrowLeft') {
                    e.preventDefault()
                    commitFloatRect({ ...cur, width: cur.width - KEY_STEP }, true)
                  } else if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    commitFloatRect({ ...cur, height: cur.height + KEY_STEP }, true)
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    commitFloatRect({ ...cur, height: cur.height - KEY_STEP }, true)
                  }
                }}
              />
            ) : (
              <div
                key={edge}
                className={`acw-resize acw-resize-${edge}`}
                onPointerDown={(e) => startFloatGesture(edge, e)}
              />
            ),
          )}
      </aside>

      {!layout.open && (
        <button
          type="button"
          className={'acw-launcher' + (running ? ' is-running' : '')}
          data-acw-launcher=""
          data-acw-workspace={workspaceId}
          title={`展开 ${titleLabel}`}
          onClick={() => {
            layout.show()
            requestAnimationFrame(() => dragBtnRef.current?.focus?.())
          }}
        >
          <span className={'acw-status-dot' + (running ? ' is-running' : '')} aria-hidden="true" />
          <span className="acw-launcher-label">{titleLabel}</span>
          {badgeText ? <span className="acw-launcher-badge">{badgeText}</span> : null}
        </button>
      )}
    </>
  )
}
