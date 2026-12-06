/**
 * DeepSeek Harness Translucent Custom Dropdown Select (`DshMenuSelect`).
 *
 * Replaces ugly OS-native `<select>` popups with DSH's frosted glass `MenuSurface`
 * card (`border-radius: 14px`, backdrop blur, prominent elevation, description
 * subtitles, active checkmark, keyboard navigation, and upward/downward placement).
 */

import React, { useEffect, useId, useRef, useState } from 'react'
import { CheckIcon, ChevronDownIcon } from './uaw-icons.jsx'

export function compactOptionLabel(label = '') {
  return String(label || '').replace(/\s*\([^)]*\)\s*$/, '').trim() || String(label || '')
}

export function DshMenuSelect({
  icon = null,
  ariaLabel,
  dataKey = '',
  heading = '',
  value = '',
  options = [],
  disabled = false,
  compact = true,
  placement = 'top', // 'top' | 'bottom'
  align = 'start', // 'start' | 'end'
  className = '',
  title = '',
  onChange,
}) {
  const [open, setOpen] = useState(false)
  const [focusIdx, setFocusIdx] = useState(-1)
  const wrapRef = useRef(null)
  const listId = useId()

  const activeOpt = options.find((o) => o.id === value) || options[0] || null
  const rawLabel = activeOpt?.name || activeOpt?.label || value || ''
  const displayLabel = compact ? compactOptionLabel(rawLabel) : rawLabel

  useEffect(() => {
    if (!open) return
    const onDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setOpen(false)
      }
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setOpen(false)
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        setFocusIdx((i) => (options.length ? (i + 1) % options.length : -1))
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        setFocusIdx((i) => (options.length ? (i - 1 + options.length) % options.length : -1))
      } else if (e.key === 'Enter' && focusIdx >= 0 && options[focusIdx]) {
        e.preventDefault()
        onChange?.(options[focusIdx].id)
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, focusIdx, options, onChange])

  if (!options.length) return null

  return (
    <div className={'uaw-select-wrap' + (className ? ` ${className}` : '')} ref={wrapRef}>
      <button
        type="button"
        className={'uaw-ghost-select' + (open ? ' is-open' : '')}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        data-uaw-select={dataKey || undefined}
        disabled={disabled}
        title={title || rawLabel}
        onClick={() => {
          if (disabled) return
          setOpen((v) => {
            const next = !v
            if (next) {
              const idx = options.findIndex((o) => o.id === value)
              setFocusIdx(idx >= 0 ? idx : 0)
            }
            return next
          })
        }}
      >
        {icon}
        <span className="uaw-ghost-select-text">{displayLabel}</span>
        <ChevronDownIcon size={12} className={'uaw-ghost-select-chev' + (open ? ' is-open' : '')} />
      </button>

      {open && (
        <div
          id={listId}
          role="listbox"
          aria-label={ariaLabel}
          className={
            'uaw-menu-pop uaw-select-pop' +
            (placement === 'top' ? ' is-top' : ' is-bottom') +
            (align === 'end' ? ' is-end' : ' is-start')
          }
        >
          {heading && <div className="uaw-menu-group-label">{heading}</div>}
          <div className="uaw-select-pop-scroll">
            {options.map((opt, idx) => {
              const selected = opt.id === value
              const label = compact ? compactOptionLabel(opt.name || opt.label || opt.id) : (opt.name || opt.label || opt.id)
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-option-value={opt.id}
                  className={
                    'uaw-menu-item uaw-select-opt' +
                    (selected ? ' is-selected' : '') +
                    (idx === focusIdx ? ' is-focused' : '')
                  }
                  onMouseEnter={() => setFocusIdx(idx)}
                  onClick={() => {
                    onChange?.(opt.id)
                    setOpen(false)
                  }}
                >
                  <div className="uaw-menu-item-copy">
                    <strong>{label}</strong>
                    {opt.description && <small>{opt.description}</small>}
                  </div>
                  {selected && <CheckIcon size={14} className="uaw-menu-check" />}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
