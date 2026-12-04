import React, { useEffect, useLayoutEffect, useRef } from 'react'
import { flushSync } from 'react-dom'

export function WorkspaceFrame({ className, children }) {
  return <div className="lw-frame"><div className={className}>{children}</div></div>
}

export function DocumentDialog({ label, title, closeLabel, close, children }) {
  const dialog = useRef(null)
  useLayoutEffect(() => {
    const el = dialog.current
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog ref={dialog} className="lw-document" aria-label={label}
      onCancel={(event) => { event.preventDefault(); close() }}>
      <header><h2>{title}</h2><button onClick={close}>{closeLabel}</button></header>
      <div className="lw-document-body">{children}</div>
    </dialog>
  )
}

export function SearchField({ label, placeholder, value, onChange, onReveal }) {
  const input = useRef(null)
  useEffect(() => {
    function shortcut(event) {
      if (event.defaultPrevented || event.isComposing || event.key !== '/' || event.altKey || event.metaKey || event.ctrlKey) return
      const target = event.target
      if (target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), dialog, [role="dialog"], .lw-chat')) return
      const workspace = input.current?.closest('.lw-root')
      if (!workspace || (target !== document.body && !workspace.contains(target))) return
      event.preventDefault()
      if (!input.current.getClientRects().length && onReveal) flushSync(onReveal)
      input.current.focus()
    }
    document.addEventListener('keydown', shortcut)
    return () => document.removeEventListener('keydown', shortcut)
  }, [onReveal])
  return (
    <label className="lw-find">
      <span className="lw-find-icon" aria-hidden="true" />
      <input ref={input} type="search" aria-label={label} aria-keyshortcuts="/" placeholder={placeholder}
        value={value} onChange={(event) => onChange(event.target.value)} />
      <kbd aria-hidden="true">/</kbd>
    </label>
  )
}
