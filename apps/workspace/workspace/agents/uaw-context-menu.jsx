/**
 * Reusable DSH Frosted-Glass Context Menu (`UawContextMenu`).
 *
 * Features:
 * - Portaled to `document.body` (`position: fixed`) so sidebar scroll/overflow never clips it
 * - Automatic viewport boundary clamping & smart edge flipping via `useLayoutEffect`
 * - Outside click, Escape, scroll, and resize dismissal
 * - Full keyboard navigation (ArrowUp / ArrowDown / Home / End / Enter / Space / Escape)
 * - Icon + label + optional shortcut/hint rows, subtle dividers, section labels, active & danger states
 */

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

const VIEWPORT_PADDING = 8

function isDividerItem(item) {
  return Boolean(item && (item.type === 'divider' || item.divider === true))
}

function isLabelItem(item) {
  return Boolean(item && item.type === 'label')
}

function isActionableItem(item) {
  return Boolean(item && !isDividerItem(item) && !isLabelItem(item) && !item.disabled)
}

export function UawContextMenu({
  open = false,
  x = 0,
  y = 0,
  items = [],
  ariaLabel = '上下文菜单',
  onClose,
}) {
  const menuRef = useRef(null)
  const [pos, setPos] = useState({ left: x, top: y, ready: false })
  const [focusedIdx, setFocusedIdx] = useState(-1)

  const actionableIndices = useMemo(() => {
    const out = []
    for (let i = 0; i < items.length; i++) {
      if (isActionableItem(items[i])) out.push(i)
    }
    return out
  }, [items])

  const hasAnyIcon = useMemo(
    () => items.some((it) => !isDividerItem(it) && !isLabelItem(it) && Boolean(it?.icon)),
    [items],
  )

  // Reset focus whenever the menu opens or changes target coordinates
  useEffect(() => {
    if (!open) {
      setFocusedIdx(-1)
      return
    }
    setFocusedIdx(-1)
  }, [open, x, y, items])

  // Clamp & flip menu cleanly within viewport bounds before paint
  useLayoutEffect(() => {
    if (!open) return
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth || 1280
    const vh = window.innerHeight || 800

    let left = x
    let top = y

    if (left + rect.width > vw - VIEWPORT_PADDING) {
      const flipped = x - rect.width
      left = flipped >= VIEWPORT_PADDING ? flipped : Math.max(VIEWPORT_PADDING, vw - rect.width - VIEWPORT_PADDING)
    }
    if (left < VIEWPORT_PADDING) left = VIEWPORT_PADDING

    if (top + rect.height > vh - VIEWPORT_PADDING) {
      const flipped = y - rect.height
      top = flipped >= VIEWPORT_PADDING ? flipped : Math.max(VIEWPORT_PADDING, vh - rect.height - VIEWPORT_PADDING)
    }
    if (top < VIEWPORT_PADDING) top = VIEWPORT_PADDING

    setPos({
      left: Math.max(VIEWPORT_PADDING, Math.floor(left)),
      top: Math.max(VIEWPORT_PADDING, Math.floor(top)),
      ready: true,
    })
  }, [open, x, y, items])

  // Focus menu container for immediate keyboard navigation
  useEffect(() => {
    if (!open) return
    menuRef.current?.focus({ preventScroll: true })
  }, [open, x, y])

  // Global dismissal & keyboard navigation listeners
  useEffect(() => {
    if (!open) return

    const handlePointerDown = (e) => {
      if (menuRef.current && menuRef.current.contains(e.target)) return
      onClose?.('outside')
    }

    const handleScroll = (e) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return
      onClose?.('scroll')
    }

    const handleWindowChange = () => {
      onClose?.('window')
    }

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose?.('escape')
        return
      }
      if (!actionableIndices.length) return

      if (e.key === 'ArrowDown') {
        e.preventDefault()
        e.stopPropagation()
        setFocusedIdx((cur) => {
          const posInList = actionableIndices.indexOf(cur)
          if (posInList < 0) return actionableIndices[0]
          return actionableIndices[(posInList + 1) % actionableIndices.length]
        })
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        e.stopPropagation()
        setFocusedIdx((cur) => {
          const posInList = actionableIndices.indexOf(cur)
          if (posInList < 0) return actionableIndices[actionableIndices.length - 1]
          return actionableIndices[(posInList - 1 + actionableIndices.length) % actionableIndices.length]
        })
      } else if (e.key === 'Home') {
        e.preventDefault()
        e.stopPropagation()
        setFocusedIdx(actionableIndices[0])
      } else if (e.key === 'End') {
        e.preventDefault()
        e.stopPropagation()
        setFocusedIdx(actionableIndices[actionableIndices.length - 1])
      } else if ((e.key === 'Enter' || e.key === ' ') && focusedIdx >= 0 && isActionableItem(items[focusedIdx])) {
        e.preventDefault()
        e.stopPropagation()
        const target = items[focusedIdx]
        onClose?.('select')
        target.onSelect?.()
      }
    }

    document.addEventListener('mousedown', handlePointerDown, true)
    document.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('resize', handleWindowChange)
    window.addEventListener('blur', handleWindowChange)
    window.addEventListener('scroll', handleScroll, true)

    return () => {
      document.removeEventListener('mousedown', handlePointerDown, true)
      document.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('resize', handleWindowChange)
      window.removeEventListener('blur', handleWindowChange)
      window.removeEventListener('scroll', handleScroll, true)
    }
  }, [open, onClose, items, actionableIndices, focusedIdx])

  if (!open || !items.length || typeof document === 'undefined') return null

  const menuNode = (
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      aria-label={ariaLabel}
      data-uaw-context-menu=""
      className={'uaw-menu-pop uaw-ctx-menu' + (pos.ready ? ' is-ready' : '')}
      style={{
        left: `${pos.left}px`,
        top: `${pos.top}px`,
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      {items.map((item, idx) => {
        if (isDividerItem(item)) {
          return <div key={item.id || `div-${idx}`} className="uaw-menu-sep uaw-ctx-sep" role="separator" />
        }
        if (isLabelItem(item)) {
          return (
            <div key={item.id || `lbl-${idx}`} className="uaw-menu-group-label uaw-ctx-label">
              {item.label}
            </div>
          )
        }
        const focused = idx === focusedIdx
        return (
          <button
            key={item.id || `item-${idx}`}
            type="button"
            role="menuitem"
            disabled={Boolean(item.disabled)}
            data-uaw-ctx-item={item.id || undefined}
            className={
              'uaw-menu-item uaw-ctx-item' +
              (focused ? ' is-focused' : '') +
              (item.active ? ' is-active' : '') +
              (item.danger ? ' is-danger' : '')
            }
            onMouseEnter={() => {
              if (!item.disabled) setFocusedIdx(idx)
            }}
            onClick={(e) => {
              e.stopPropagation()
              if (item.disabled) return
              onClose?.('select')
              item.onSelect?.()
            }}
          >
            {(item.icon || hasAnyIcon) && (
              <span className="uaw-ctx-icon" aria-hidden="true">
                {item.icon || null}
              </span>
            )}
            <span className="uaw-ctx-text">{item.label}</span>
            {item.shortcut && <span className="uaw-ctx-shortcut">{item.shortcut}</span>}
          </button>
        )
      })}
    </div>
  )

  return createPortal(menuNode, document.body)
}
