/**
 * VS Code-Style Floating In-Tab Code & Diff Search Bar (`⌘F` / `Ctrl+F`).
 *
 * Supports:
 * - Case Sensitive (`Aa`), Whole Word (`ab`), and Regex (`.*`) toggles
 * - CJK IME composition safety (`createImeCompositionTracker`)
 * - Live `activeIndex / totalCount` counter and invalid-regex feedback
 * - `Enter` / `⇧Enter` / `⌘G` / `⇧⌘G` / `F3` / `Esc` keyboard ergonomics
 */

import React, { useEffect, useRef } from 'react'
import { createImeCompositionTracker } from '../shared/ime-guard.mjs'
import { ChevronDownIcon, ChevronUpIcon, CloseIcon, SearchIcon } from './uaw-icons.jsx'

export function UawCodeFindBar({
  open = false,
  query = '',
  caseSensitive = false,
  wholeWord = false,
  regex = false,
  error = '',
  activeIndex = -1,
  totalCount = 0,
  focusNonce = 0,
  placeholder = '在当前标签页查找…',
  onQueryChange,
  onToggleCaseSensitive,
  onToggleWholeWord,
  onToggleRegex,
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

  const hasQuery = Boolean(query)
  const hasMatches = totalCount > 0 && !error
  const countLabel = error
    ? '正则无效'
    : !hasQuery
      ? ''
      : hasMatches
        ? `${activeIndex >= 0 ? activeIndex + 1 : 0} / ${totalCount}`
        : '无匹配'

  return (
    <div
      className="uaw-code-find-bar"
      role="search"
      aria-label="在当前标签页内查找关键词"
      data-uaw-code-find-bar=""
    >
      <SearchIcon size={13} className="uaw-code-find-ic" />
      <input
        ref={inputRef}
        type="text"
        className="uaw-code-find-input"
        data-uaw-code-find-input=""
        value={query}
        placeholder={placeholder}
        aria-label={placeholder}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => onQueryChange?.(e.target.value)}
        onCompositionStart={ime.onCompositionStart}
        onCompositionUpdate={ime.onCompositionUpdate}
        onCompositionEnd={ime.onCompositionEnd}
        onBlur={ime.reset}
        onKeyDown={(e) => {
          if (ime.shouldIgnoreKeyDown(e)) return
          const keyLower = String(e.key || '').toLowerCase()
          if (e.key === 'Enter') {
            e.preventDefault()
            if (e.shiftKey) onPrev?.()
            else onNext?.()
          } else if (
            ((e.metaKey || e.ctrlKey) && !e.altKey && keyLower === 'g') ||
            (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === 'F3')
          ) {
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
          className="uaw-code-find-btn"
          title="清空"
          aria-label="清空查找"
          onClick={() => {
            onQueryChange?.('')
            inputRef.current?.focus()
          }}
        >
          <CloseIcon size={11} />
        </button>
      )}

      {countLabel && (
        <span
          className={
            'uaw-code-find-count uaw-tabular' +
            (error || (!hasMatches && hasQuery) ? ' is-empty' : '')
          }
          title={error || undefined}
          data-uaw-code-find-count=""
        >
          {countLabel}
        </span>
      )}

      <span className="uaw-code-find-sep" aria-hidden="true" />

      <button
        type="button"
        className={'uaw-code-find-toggle' + (caseSensitive ? ' is-active' : '')}
        data-uaw-code-find-case=""
        title="区分大小写 (Aa)"
        aria-label="区分大小写"
        aria-pressed={caseSensitive}
        onClick={() => {
          onToggleCaseSensitive?.()
          inputRef.current?.focus()
        }}
      >
        Aa
      </button>

      <button
        type="button"
        className={'uaw-code-find-toggle' + (wholeWord ? ' is-active' : '')}
        data-uaw-code-find-word=""
        title="全词匹配 (ab)"
        aria-label="全词匹配"
        aria-pressed={wholeWord}
        onClick={() => {
          onToggleWholeWord?.()
          inputRef.current?.focus()
        }}
      >
        ab
      </button>

      <button
        type="button"
        className={'uaw-code-find-toggle' + (regex ? ' is-active' : '')}
        data-uaw-code-find-regex=""
        title="使用正则表达式 (.*)"
        aria-label="使用正则表达式"
        aria-pressed={regex}
        onClick={() => {
          onToggleRegex?.()
          inputRef.current?.focus()
        }}
      >
        .*
      </button>

      <span className="uaw-code-find-sep" aria-hidden="true" />

      <button
        type="button"
        className="uaw-code-find-btn"
        disabled={!hasMatches}
        title="上一个匹配 (⇧Enter)"
        aria-label="上一个匹配"
        onClick={() => onPrev?.()}
      >
        <ChevronUpIcon size={13} />
      </button>

      <button
        type="button"
        className="uaw-code-find-btn"
        disabled={!hasMatches}
        title="下一个匹配 (Enter)"
        aria-label="下一个匹配"
        onClick={() => onNext?.()}
      >
        <ChevronDownIcon size={13} />
      </button>

      <button
        type="button"
        className="uaw-code-find-btn"
        title="关闭查找 (Esc)"
        aria-label="关闭查找"
        onClick={() => onClose?.()}
      >
        <CloseIcon size={12} />
      </button>
    </div>
  )
}
