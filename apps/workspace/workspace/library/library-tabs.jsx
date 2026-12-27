import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

/**
 * Shared Library Tab Strip primitive implementing Siling's single tab design language:
 * - variant="document": VS Code / Scratchpad-style elevated tabs (36px height, top 2px crimson/accent
 *   bar, dot-to-close affordance, optional '+' button, drag-drop target hooks, middle-click close)
 * - variant="strip": Sleek horizontal view/section tabs (shared bottom 2px crimson/accent bar,
 *   tabular badge counts, hairline divider, roving keyboard arrow navigation)
 */
export function useTabArrowNavigation(containerRef, onActivateIndex) {
  return useCallback(
    (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
      const el = containerRef.current
      if (!el) return
      const buttons = [...el.querySelectorAll('[role="tab"]:not([disabled])')]
      if (!buttons.length) return
      const curIdx = buttons.indexOf(document.activeElement)
      if (curIdx < 0) return
      event.preventDefault()
      let nextIdx = curIdx
      if (event.key === 'ArrowRight') nextIdx = (curIdx + 1) % buttons.length
      else if (event.key === 'ArrowLeft') nextIdx = (curIdx - 1 + buttons.length) % buttons.length
      else if (event.key === 'Home') nextIdx = 0
      else if (event.key === 'End') nextIdx = buttons.length - 1
      const target = buttons[nextIdx]
      target?.focus()
      if (onActivateIndex) onActivateIndex(nextIdx, target)
    },
    [containerRef, onActivateIndex],
  )
}

export function LibraryDocumentTabs({
  label = '文档标签页',
  items = [],
  activeId = '',
  onSelect,
  onClose,
  onAdd,
  addLabel = '新建或打开',
  addTitle = '打开新标签页',
  actions = null,
  className = '',
  emptyHint = '',
}) {
  const scrollRef = useRef(null)
  const onKeyDown = useTabArrowNavigation(scrollRef)

  return (
    <div className={'lib-doctabbar' + (className ? ' ' + className : '')}>
      <div
        ref={scrollRef}
        className="lib-doctabs-scroll"
        role="tablist"
        aria-label={label}
        onKeyDown={onKeyDown}
      >
        {items.map((item) => {
          const isActive = item.id === activeId
          const closable = Boolean(onClose && item.closable !== false)
          return (
            <div
              key={item.id}
              role="tab"
              aria-selected={isActive}
              aria-current={isActive ? 'page' : undefined}
              tabIndex={isActive ? 0 : -1}
              data-lib-tab-id={item.id}
              data-lib-tab-type={item.kind || undefined}
              {...(item.dataAttrs || {})}
              className={
                'lib-doctab' +
                (isActive ? ' is-active' : '') +
                (item.dirty || item.hasContent ? ' has-dot' : '') +
                (item.dropReady ? ' is-drop-ready' : '') +
                (item.dropHover ? ' is-drop-hover' : '') +
                (item.className ? ' ' + item.className : '')
              }
              title={item.titleAttr || item.label}
              onClick={() => onSelect?.(item.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onSelect?.(item.id)
                }
              }}
              onAuxClick={(e) => {
                if (closable && e.button === 1) {
                  e.preventDefault()
                  onClose(item.id, e)
                }
              }}
              onDragOver={item.onDragOver}
              onDragEnter={item.onDragEnter}
              onDragLeave={item.onDragLeave}
              onDrop={item.onDrop}
            >
              {item.badge && <span className={'lib-doctab-badge' + (item.badgeTone ? ` is-${item.badgeTone}` : '')}>{item.badge}</span>}
              {item.icon && <span className="lib-doctab-icon" aria-hidden="true">{item.icon}</span>}
              <span className="lib-doctab-label">{item.label}</span>
              {item.count !== undefined && item.count !== null && (
                <span className="lib-doctab-count">{item.count}</span>
              )}
              {closable && (
                <button
                  type="button"
                  className="lib-doctab-close"
                  aria-label={`关闭 ${item.label}`}
                  title="关闭标签页"
                  onClick={(e) => {
                    e.stopPropagation()
                    onClose(item.id, e)
                  }}
                >
                  <span className="lib-doctab-dot" aria-hidden="true" />
                  <span className="lib-doctab-x" aria-hidden="true">×</span>
                </button>
              )}
            </div>
          )
        })}
        {items.length === 0 && emptyHint && (
          <span className="lib-doctab-empty">{emptyHint}</span>
        )}
        {onAdd && (
          <button
            type="button"
            className="lib-doctab-add"
            aria-label={addLabel}
            title={addTitle}
            onClick={onAdd}
          >
            +
          </button>
        )}
      </div>
      {actions && <div className="lib-doctabbar-actions">{actions}</div>}
    </div>
  )
}

export function LibraryStripTabs({
  label = '视图切换',
  items = [],
  activeId = '',
  onSelect,
  className = '',
  size = 'md',
}) {
  const navRef = useRef(null)
  const onKeyDown = useTabArrowNavigation(navRef)

  return (
    <div
      ref={navRef}
      className={'rd-tabs lib-striptabs' + (size === 'sm' ? ' is-sm' : '') + (className ? ' ' + className : '')}
      role="tablist"
      aria-label={label}
      onKeyDown={onKeyDown}
    >
      {items.map((item) => {
        const isActive = item.id === activeId
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-current={isActive ? 'page' : undefined}
            tabIndex={isActive ? 0 : -1}
            {...(item.dataAttrs || {})}
            className={isActive ? 'is-active' : undefined}
            title={item.titleAttr || undefined}
            disabled={item.disabled}
            onClick={() => onSelect?.(item.id)}
          >
            <span>{item.label}</span>
            {item.count !== undefined && item.count !== null && <small>{item.count}</small>}
          </button>
        )
      })}
    </div>
  )
}

/**
 * Viewport-safe portal popover used by compact Library headers (`操作 ▾` / `⋯`)
 * so secondary actions can fold out of multi-row toolbars without clipping.
 */
export function LibraryActionPopover({
  open,
  anchorEl,
  onClose,
  label = '更多操作',
  className = '',
  children,
}) {
  const popRef = useRef(null)
  const [pos, setPos] = useState({ top: -9999, left: -9999 })

  useLayoutEffect(() => {
    if (!open || !anchorEl) return
    const update = () => {
      const aRect = anchorEl.getBoundingClientRect()
      const pRect = popRef.current?.getBoundingClientRect() || { width: 256, height: 220 }
      const margin = 8
      const vw = window.innerWidth
      const vh = window.innerHeight
      let left = aRect.right - pRect.width
      if (left < margin) left = margin
      if (left + pRect.width > vw - margin) left = Math.max(margin, vw - pRect.width - margin)
      let top = aRect.bottom + 4
      if (top + pRect.height > vh - margin && aRect.top - pRect.height - 4 > margin) {
        top = aRect.top - pRect.height - 4
      } else if (top + pRect.height > vh - margin) {
        top = Math.max(margin, vh - pRect.height - margin)
      }
      setPos({ top: Math.round(top), left: Math.round(left) })
    }
    update()
    const raf = requestAnimationFrame(update)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [open, anchorEl])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e) => {
      if (popRef.current?.contains(e.target) || anchorEl?.contains(e.target)) return
      onClose?.()
    }
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose?.()
        anchorEl?.focus?.()
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, anchorEl, onClose])

  if (!open || typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={popRef}
      className={'lib-action-popover' + (className ? ' ' + className : '')}
      role="dialog"
      aria-label={label}
      style={{ top: `${pos.top}px`, left: `${pos.left}px` }}
    >
      {children}
    </div>,
    document.body,
  )
}
