/**
 * Shared form primitive controls for Unified Settings panels.
 */

import React from 'react'

export function SwitchControl({ checked, disabled = false, onChange, label, desc, dataAttr }) {
  return (
    <label className={'uaw-switch-row' + (disabled ? ' is-disabled' : '')}>
      <span className="uaw-switch-copy">
        <strong>{label}</strong>
        {desc ? <small>{desc}</small> : null}
      </span>
      <span className="uaw-switch-wrap">
        <input
          type="checkbox"
          className="uaw-switch-input"
          checked={Boolean(checked)}
          disabled={disabled}
          onChange={(e) => onChange?.(e.target.checked)}
          {...(dataAttr ? { [dataAttr]: '' } : {})}
        />
        <span className="uaw-switch-track" aria-hidden="true">
          <span className="uaw-switch-thumb" />
        </span>
      </span>
    </label>
  )
}
