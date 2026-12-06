/**
 * Reusable declarative Quick Actions Bar for `AgentChatWindowPlugin`.
 *
 * Each workspace declares its own contextual quick action buttons with one of
 * three standardized trigger modes:
 * - `'send'`: immediately dispatches `action.prompt` to the active Agent session
 * - `'prefill'`: populates the unified composer draft for review/pasting
 * - `'callback'`: invokes a workspace-specific structured handler (`paper.note`, etc.)
 */

import React from 'react'

export function QuickActionsBar({ actions = [], disabled = false, onSend, onPrefill }) {
  if (!Array.isArray(actions) || actions.length === 0) return null

  const handleTrigger = (action) => {
    if (disabled || action.disabled) return
    if (action.mode === 'callback') {
      action.onTrigger?.(action)
      return
    }
    if (action.mode === 'prefill') {
      onPrefill?.(action.prompt, action)
      return
    }
    if (action.prompt) {
      onSend?.(action.prompt, action)
    } else {
      action.onTrigger?.(action)
    }
  }

  return (
    <div className="acw-quick-actions" role="toolbar" aria-label="工作区快捷指令" data-acw-quick-actions="">
      {actions.map((action) => (
        <button
          key={action.id}
          type="button"
          className={
            'acw-quick-chip' +
            (action.active ? ' is-active' : '') +
            (action.tone && action.tone !== 'default' ? ` is-${action.tone}` : '')
          }
          data-acw-quick-action={action.id}
          disabled={disabled || action.disabled}
          title={action.title || action.label}
          onClick={() => handleTrigger(action)}
        >
          {action.label}
        </button>
      ))}
    </div>
  )
}
