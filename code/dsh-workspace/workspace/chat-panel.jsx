import React, { useRef, useState } from 'react'

const margin = 8
const storageKey = 'library.chatFloatRect'
const clamp = (value, min, max) => Math.max(min, Math.min(value, max))
const arrows = { ArrowLeft: [-16, 0], ArrowRight: [16, 0], ArrowUp: [0, -16], ArrowDown: [0, 16] }

function readRect() {
  try {
    const rect = JSON.parse(localStorage.getItem(storageKey))
    if (rect && ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(rect[key]))) return rect
  } catch {
    // Use the default position if the saved browser preference is unavailable.
  }
  return null
}

let sharedChatOpen = null
let sharedChatMode = null
let sharedRestoreMode = 'floating'

export function useChatWindow(defaultOpen, defaultMode = 'floating') {
  const [userOpen, setUserOpen] = useState(() => sharedChatOpen)
  const open = userOpen ?? defaultOpen
  const [userMode, setUserMode] = useState(() => sharedChatMode)
  const mode = userMode ?? defaultMode
  const restoreMode = useRef(sharedRestoreMode)
  const [width, setWidth] = useState(() =>
    clamp(Number(localStorage.getItem('library.chatWidth')) || 480, 280, 960),
  )

  function setOpen(next) {
    sharedChatOpen = next
    setUserOpen(next)
  }
  function setMode(next) {
    sharedChatMode = next
    setUserMode(next)
  }
  function resizeSidebar(value) {
    const next = clamp(Math.round(value), 280, 960)
    setWidth(next)
    localStorage.setItem('library.chatWidth', String(next))
  }
  function maximize() {
    if (mode === 'maximized') {
      sharedChatMode = restoreMode.current
      setUserMode(restoreMode.current)
    } else {
      restoreMode.current = mode
      sharedRestoreMode = mode
      sharedChatMode = 'maximized'
      setUserMode('maximized')
    }
  }
  return {
    mode,
    setMode,
    maximize,
    open,
    show: () => setOpen(true),
    minimize: () => setOpen(false),
    width,
    resizeSidebar,
    docked: open && mode === 'docked',
  }
}

const paths = {
  chat: 'M4 5h16v11H9l-5 4V5Z M8 9h8 M8 12h5',
  dock: 'M3 5h18v14H3z M14 5v14',
  float: 'M4 8V4h13 M8 8h12v12H8z',
  minimize: 'M5 16h14',
  maximize: 'M5 5h14v14H5z',
  restore: 'M8 8V4h12v12h-4 M4 8h12v12H4z',
}
function Icon({ name }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  )
}

function WindowButton({ icon, label, onClick }) {
  return (
    <button type="button" className="lw-window-button" aria-label={label} title={label} onClick={onClick}>
      <Icon name={icon} />
    </button>
  )
}

function fitRect(rect, host) {
  const width = clamp(rect.width, Math.min(300, host.clientWidth - 2 * margin), host.clientWidth - 2 * margin)
  const height = clamp(
    rect.height,
    Math.min(260, host.clientHeight - 2 * margin),
    host.clientHeight - 2 * margin,
  )
  return {
    width,
    height,
    x: clamp(rect.x, margin, host.clientWidth - width - margin),
    y: clamp(rect.y, margin, host.clientHeight - height - margin),
  }
}

function adjust(start, dx, dy, edge, host) {
  if (edge === 'move') return fitRect({ ...start, x: start.x + dx, y: start.y + dy }, host)
  let { x, y, width, height } = start
  const right = x + width,
    bottom = y + height
  if (edge.includes('w')) {
    x = clamp(x + dx, margin, right - Math.min(300, width))
    width = right - x
  }
  if (edge.includes('n')) {
    y = clamp(y + dy, margin, bottom - Math.min(260, height))
    height = bottom - y
  }
  if (edge.includes('e')) width = clamp(width + dx, Math.min(300, width), host.clientWidth - x - margin)
  if (edge.includes('s')) height = clamp(height + dy, Math.min(260, height), host.clientHeight - y - margin)
  return { x, y, width, height }
}

export function ChatPanel({ chat, leading, tabs, drawer, drawerOpen = false, titleLabel = '研究助手', children }) {
  const [rect, setRect] = useState(readRect)
  const [snap, setSnap] = useState(false)
  const panel = useRef(null)
  const title = useRef(null)
  const launcher = useRef(null)
  const drag = useRef(null)
  const { mode, docked } = chat

  function measure() {
    const bounds = panel.current.parentElement.getBoundingClientRect()
    const box = panel.current.getBoundingClientRect()
    return { x: box.left - bounds.left, y: box.top - bounds.top, width: box.width, height: box.height }
  }
  function save(next) {
    localStorage.setItem(storageKey, JSON.stringify(next))
  }
  function updateDrag(e, active) {
    const host = panel.current.parentElement
    const dx = e.clientX - active.x,
      dy = e.clientY - active.y
    if (active.fromDock && !active.detached) {
      if (dx > -16) return
      const bounds = host.getBoundingClientRect()
      const width = rect?.width || 436
      active.start = fitRect(
        {
          width,
          height: rect?.height || 480,
          x: active.x - bounds.left - Math.min(active.grabX, width / 2),
          y: active.y - bounds.top - active.grabY,
        },
        host,
      )
      active.detached = true
      chat.setMode('floating')
    }
    active.next = adjust(active.start, dx, dy, active.edge, host)
    active.snap =
      active.edge === 'move' && dx > 6 && active.start.x + active.start.width + dx >= host.clientWidth - 18
    setRect(active.next)
    setSnap(active.snap)
  }
  function end(e, commit) {
    const active = drag.current
    if (active?.id !== e.pointerId) return
    drag.current = null
    if (commit) {
      updateDrag(e, active)
      if (active.next) save(active.next)
      if (active.snap) chat.setMode('docked')
    } else {
      setRect(active.original)
      if (active.fromDock) chat.setMode('docked')
    }
    setSnap(false)
  }
  function controls(edge) {
    return {
      onPointerDown(e) {
        if (!e.isPrimary || e.button !== 0 || mode === 'maximized' || drag.current) return
        const box = panel.current.getBoundingClientRect()
        drag.current = {
          id: e.pointerId,
          target: e.currentTarget,
          edge,
          start: measure(),
          original: rect,
          x: e.clientX,
          y: e.clientY,
          fromDock: docked,
          grabX: e.clientX - box.left,
          grabY: e.clientY - box.top,
        }
        e.currentTarget.setPointerCapture(e.pointerId)
      },
      onPointerMove(e) {
        if (drag.current?.id === e.pointerId && drag.current.target === e.currentTarget)
          updateDrag(e, drag.current)
      },
      onPointerUp(e) {
        if (drag.current?.target === e.currentTarget) end(e, true)
      },
      onPointerCancel(e) {
        if (drag.current?.target === e.currentTarget) end(e, false)
      },
      onLostPointerCapture(e) {
        if (drag.current?.target === e.currentTarget) end(e, false)
      },
      onKeyDown(e) {
        const delta = arrows[e.key]
        if (mode !== 'floating' || !delta) return
        e.preventDefault()
        const next = adjust(measure(), ...delta, edge, panel.current.parentElement)
        setRect(next)
        save(next)
      },
    }
  }
  const headerMove = controls('move')
  const isInteractive = (target) =>
    target instanceof Element && Boolean(target.closest('button, a, input, select, textarea, [role="button"]'))
  const headerDrag = {
    onPointerDown(e) {
      if (!isInteractive(e.target)) headerMove.onPointerDown(e)
    },
    onPointerMove: headerMove.onPointerMove,
    onPointerUp: headerMove.onPointerUp,
    onPointerCancel: headerMove.onPointerCancel,
    onLostPointerCapture: headerMove.onLostPointerCapture,
    onDoubleClick(e) {
      if (!isInteractive(e.target)) chat.maximize()
    },
  }
  const style =
    mode === 'floating' && rect
      ? {
          '--lw-x': rect.x + 'px',
          '--lw-y': rect.y + 'px',
          '--lw-w': rect.width + 'px',
          '--lw-h': rect.height + 'px',
        }
      : undefined
  return (
    <>
      {docked && (
        <div
          className="lw-handle"
          role="separator"
          tabIndex={0}
          aria-label="调整 Agent 宽度"
          aria-orientation="vertical"
          aria-valuemin={280}
          aria-valuemax={960}
          aria-valuenow={chat.width}
          onPointerDown={(e) => {
            if (e.isPrimary && e.button === 0) e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId))
              chat.resizeSidebar(panel.current.parentElement.getBoundingClientRect().right - e.clientX)
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
              e.preventDefault()
              chat.resizeSidebar(chat.width + (e.key === 'ArrowLeft' ? 20 : -20))
            }
          }}
        />
      )}
      {snap && chat.open && (
        <div className="lw-snap-preview" aria-hidden="true">
          <span>松开以停靠</span>
        </div>
      )}
      <aside
        ref={panel}
        hidden={!chat.open}
        aria-label={titleLabel}
        className={'lw-chat lw-' + mode}
        style={style}
      >
        <header className={tabs ? 'lw-chat-header lw-chat-header-tabbed' : 'lw-chat-header'} {...headerDrag}>
          {leading}
          <button
            ref={title}
            type="button"
            className="lw-drag"
            aria-label="移动聊天浮窗"
            title={docked ? `${titleLabel} · 向左拖出侧栏` : `${titleLabel} · 拖动移动窗口，拖至右边缘停靠`}
            onDoubleClick={chat.maximize}
            {...controls('move')}
          >
            <Icon name="chat" />
            <span className="lw-drag-label">{titleLabel}</span>
          </button>
          {tabs}
          <div className="lw-window-actions">
            {mode !== 'maximized' && (
              <WindowButton
                icon={docked ? 'float' : 'dock'}
                label={docked ? '悬浮聊天' : '停靠到侧栏'}
                onClick={() => chat.setMode(docked ? 'floating' : 'docked')}
              />
            )}
            <WindowButton
              icon="minimize"
              label="最小化聊天窗口"
              onClick={() => {
                chat.minimize()
                requestAnimationFrame(() => launcher.current?.focus())
              }}
            />
            <WindowButton
              icon={mode === 'maximized' ? 'restore' : 'maximize'}
              label={mode === 'maximized' ? '还原聊天窗口' : '最大化聊天窗口'}
              onClick={chat.maximize}
            />
          </div>
        </header>
        <div className="lw-chat-stage">
          <div className="lw-chat-content" inert={drawerOpen ? '' : undefined}>
            {children}
          </div>
          {drawer}
        </div>
        {mode === 'floating' &&
          ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'].map((edge) =>
            edge === 'se' ? (
              <button
                key={edge}
                type="button"
                className="lw-resize"
                data-edge={edge}
                aria-label="调整聊天浮窗大小"
                title="拖动或使用方向键调整窗口大小"
                {...controls(edge)}
              />
            ) : (
              <div key={edge} className="lw-resize" data-edge={edge} aria-hidden="true" {...controls(edge)} />
            ),
          )}
      </aside>
      {!chat.open && (
        <button
          ref={launcher}
          type="button"
          className="lw-chat-launcher"
          aria-label={'唤出' + titleLabel}
          title={'唤出' + titleLabel}
          onClick={() => {
            chat.show()
            requestAnimationFrame(() => title.current?.focus())
          }}
        >
          <Icon name="chat" />
          <span>{titleLabel}</span>
        </button>
      )}
    </>
  )
}
