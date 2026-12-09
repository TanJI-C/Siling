import React, { useEffect, useLayoutEffect, useRef } from 'react'
import { flushSync } from 'react-dom'
import { SilingMark } from './siling-brand.jsx'
import { WorkspaceUpdateButton } from './workspace-update.jsx'

export function WorkspaceFrame({ className, children }) {
  return <div className="lw-frame"><div className={className}>{children}</div></div>
}

export function WorkspaceIcon({ kind, size = 14 }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {kind === 'library' ? (
        <path d="M5 4.5h3.5v15H5zm5.2 0h3.6v15h-3.6zm5.3 1.4 3.4-.9 2.6 14.5-3.4.9z" />
      ) : kind === 'agents' ? (
        <path d="M4.5 6.5h6v5h-6zm9 0h6v5h-6zm-9 7.5h6v5h-6zm9 2.5h6M16.5 13.5v6" />
      ) : kind === 'mail' ? (
        <path d="M3.5 6.5h17v11h-17z M4 7l8 5.8L20 7" />
      ) : kind === 'personal' ? (
        <path d="M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Zm3.2 5.3-1.9 4.5-4.5 1.9 1.9-4.5 4.5-1.9Z" />
      ) : (
        <path d="M4.5 5.5h15v10.5H9.5l-5 3.5V5.5Z M8.5 9.5h7 M8.5 12.5h4.5" />
      )}
    </svg>
  )
}

export function openDshSettings(ctx) {
  const catalog = ctx?.get?.('shortcuts')?.catalog?.getSnapshot?.()
  const entry = catalog?.find((row) => row.id === 'settings.open')
  const binding = entry?.bindings?.[0]
  const mac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)
  if (binding) {
    const mods = new Set(binding.modifiers || [])
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        code: binding.code,
        key: binding.code === 'Comma' ? ',' : binding.code,
        metaKey: mods.has('meta') || (mac && mods.has('primary')),
        ctrlKey: mods.has('ctrl') || (!mac && mods.has('primary')),
        altKey: mods.has('alt'),
        shiftKey: mods.has('shift'),
        bubbles: true,
        cancelable: true,
      }),
    )
    return
  }
  window.dispatchEvent(
    new KeyboardEvent('keydown', {
      code: 'Comma',
      key: ',',
      metaKey: mac,
      ctrlKey: !mac,
      altKey: true,
      bubbles: true,
      cancelable: true,
    }),
  )
}

export function openWorkspaceSettings({ workspace = '', tab = '', section = '' } = {}) {
  try {
    window.dispatchEvent(
      new CustomEvent('workspace:open-settings', {
        detail: {
          workspace: typeof workspace === 'string' ? workspace : '',
          tab: typeof tab === 'string' ? tab : '',
          section: typeof section === 'string' ? section : '',
        },
      }),
    )
  } catch {
    // ignore
  }
}

export function WorkspaceToolbarActions(props) {
  return (
    <>
      <WorkspaceUpdateButton />
      <WorkspaceSettingsButton {...props} />
    </>
  )
}

export function WorkspaceSettingsButton({
  workspace = 'agents',
  tab = 'general',
  className = 'lw-top-icon-btn',
  title = 'Siling 设置（开机自启、外观、桌面应用与运行时设置）',
  onClick,
}) {
  return (
    <button
      type="button"
      className={className}
      data-workspace-settings-trigger={workspace}
      data-uaw-settings-trigger=""
      aria-label="设置"
      title={title}
      onClick={() => {
        if (onClick) onClick()
        else openWorkspaceSettings({ workspace, tab })
      }}
    >
      <SettingsIcon size={15} />
    </button>
  )
}

export function SettingsIcon({ size = 14 }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  )
}

export function WorkspaceSwitcher({
  active,
  onOrdinary,
  onLibrary,
  onAgents,
  onMail,
  onPersonal,
  mailUnread = 0,
  compact = false,
  showOrdinary = false,
}) {
  return (
    <div
      className={'lw-ws-switch' + (compact ? ' lw-ws-switch-compact' : '')}
      role="group"
      aria-label="切换工作区"
    >
      <span className="siling-ws-brand" title="Siling（硅绫 / 司灵）" aria-hidden="true">
        <SilingMark size={16} />
      </span>
      {onAgents && (
        <button
          type="button"
          className="lw-ws-option"
          aria-pressed={active === 'agents'}
          title="切换到 Agent 工作台（主底座：DSH 内置 / Codex / Antigravity 统一会话与配置）"
          onClick={active === 'agents' ? undefined : onAgents}
        >
          <WorkspaceIcon kind="agents" size={13} />
          <span>Agent 工作台</span>
        </button>
      )}
      <button
        type="button"
        className="lw-ws-option"
        aria-pressed={active === 'library'}
        title="切换到 Library 研究工作区"
        onClick={active === 'library' ? undefined : onLibrary}
      >
        <WorkspaceIcon kind="library" size={13} />
        <span>Library</span>
      </button>
      {onPersonal && (
        <button
          type="button"
          className="lw-ws-option"
          aria-pressed={active === 'personal'}
          title="切换到个人管家工作区（日程、承诺、订阅、生活事务与目标防偏航）"
          onClick={active === 'personal' ? undefined : onPersonal}
        >
          <WorkspaceIcon kind="personal" size={13} />
          <span>个人管家</span>
        </button>
      )}
      {onMail && (
        <button
          type="button"
          className="lw-ws-option"
          aria-pressed={active === 'mail'}
          title="切换到邮件工作台（多邮箱聚合 + 统一 Agent Chat 浮窗）"
          onClick={active === 'mail' ? undefined : onMail}
        >
          <WorkspaceIcon kind="mail" size={13} />
          <span>邮件{mailUnread > 0 ? ` (${mailUnread > 99 ? '99+' : mailUnread})` : ''}</span>
        </button>
      )}
      {showOrdinary && onOrdinary && (
        <button
          type="button"
          className="lw-ws-option"
          aria-pressed={active === 'ordinary'}
          title="切换到原始 DSH 界面"
          onClick={active === 'ordinary' ? undefined : onOrdinary}
        >
          <WorkspaceIcon kind="ordinary" size={13} />
          <span>普通对话</span>
        </button>
      )}
    </div>
  )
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
      if (target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), dialog, [role="dialog"], .acw-window')) return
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
