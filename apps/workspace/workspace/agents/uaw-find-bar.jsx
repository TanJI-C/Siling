/**
 * Floating In-Page Keyword Search Bar for Agent 工作台 (`⌘F` / `Ctrl+F`).
 *
 * Mirrors macOS / browser find bar ergonomics while matching Siling's DSH design
 * tokens, supporting CJK IME composition safety, case-sensitivity toggle,
 * match counter (`1 / N` or `无匹配`), and keyboard navigation (`Enter` / `⇧Enter` / `Esc`).
 */

import React, { useEffect, useRef } from 'react'
import { createImeCompositionTracker } from '../shared/ime-guard.mjs'
import { ChevronDownIcon, ChevronUpIcon, CloseIcon, SearchIcon } from './uaw-icons.jsx'
import { normalizeFindQuery } from './uaw-find.mjs'

export function UawFindBar({
  open = false,
  query = '',
  caseSensitive = false,
  activeIndex = -1,
  totalCount = 0,
  capped = false,
  focusNonce = 0,
  onQueryChange,
  onToggleCaseSensitive,
  onPrev,
  onNext,
  onClose,
}) {
  const inputRef = useRef(null)
  const imeRef = useRef(null)
  if (!imeRef.current) imeRef.current = createImeCompositionTracker()
  const ime = imeRef.current

  useEffect(() => {
    if (!open) return
    const focusInput = () => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      el.select()
    }
    focusInput()
    const rafId = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(focusInput) : 0
    return () => {
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
    }
  }, [open, focusNonce])

  if (!open) return null

  const hasQuery = Boolean(normalizeFindQuery(query))
  const hasMatches = totalCount > 0
  const countLabel = !hasQuery
    ? ''
    : hasMatches
      ? `${activeIndex >= 0 ? activeIndex + 1 : 0} / ${capped ? `${totalCount}+` : totalCount}`
      : '无匹配'

  return (
    <div
      className="uaw-find-bar"
      role="search"
      aria-label="在当前页面查找关键词"
      data-uaw-find-bar=""
    >
      <span className="uaw-find-ic" aria-hidden="true">
        <SearchIcon size={14} />
      </span>

      <input
        ref={inputRef}
        type="text"
        className="uaw-find-input"
        data-uaw-find-input=""
        value={query}
        placeholder="查找关键词…"
        aria-label="查找关键词"
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => onQueryChange?.(e.target.value)}
        onCompositionStart={ime.onCompositionStart}
        onCompositionUpdate={ime.onCompositionUpdate}
        onCompositionEnd={ime.onCompositionEnd}
        onBlur={ime.reset}
        onKeyDown={(e) => {
          if (ime.shouldIgnoreKeyDown(e)) return
          if (e.key === 'Enter') {
            e.preventDefault()
            if (e.shiftKey) onPrev?.()
            else onNext?.()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onClose?.()
          }
        }}
      />

      {query.length > 0 && (
        <button
          type="button"
          className="uaw-find-btn uaw-find-clear"
          data-uaw-find-clear=""
          aria-label="清空查找内容"
          title="清空"
          onClick={() => {
            onQueryChange?.('')
            inputRef.current?.focus()
          }}
        >
          <CloseIcon size={12} />
        </button>
      )}

      {countLabel && (
        <span
          className={'uaw-find-count' + (!hasMatches ? ' is-empty' : '')}
          data-uaw-find-count=""
          aria-live="polite"
        >
          {countLabel}
        </span>
      )}

      <span className="uaw-find-sep" aria-hidden="true" />

      <button
        type="button"
        className={'uaw-find-btn uaw-find-case' + (caseSensitive ? ' is-active' : '')}
        data-uaw-find-case=""
        aria-label="区分大小写"
        aria-pressed={caseSensitive}
        title={caseSensitive ? '已开启区分大小写' : '区分大小写'}
        onClick={() => {
          onToggleCaseSensitive?.()
          inputRef.current?.focus()
        }}
      >
        Aa
      </button>

      <button
        type="button"
        className="uaw-find-btn"
        data-uaw-find-prev=""
        disabled={!hasMatches}
        aria-label="上一个匹配"
        title="上一个匹配 (⇧Enter)"
        onClick={() => onPrev?.()}
      >
        <ChevronUpIcon size={14} />
      </button>

      <button
        type="button"
        className="uaw-find-btn"
        data-uaw-find-next=""
        disabled={!hasMatches}
        aria-label="下一个匹配"
        title="下一个匹配 (Enter)"
        onClick={() => onNext?.()}
      >
        <ChevronDownIcon size={14} />
      </button>

      <button
        type="button"
        className="uaw-find-btn"
        data-uaw-find-close=""
        aria-label="关闭查找"
        title="关闭查找 (Esc)"
        onClick={() => onClose?.()}
      >
        <CloseIcon size={14} />
      </button>
    </div>
  )
}
