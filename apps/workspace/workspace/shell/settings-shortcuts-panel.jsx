/**
 * Global & Workspace Keyboard Shortcuts settings panel.
 * Extracted from `unified-settings-panels.jsx` for modularity.
 */

import React, { useEffect, useState } from 'react'
import { RefreshIcon } from '../agents/uaw-icons.jsx'
import {
  BUILTIN_SHORTCUT_GROUPS,
  SHORTCUT_ACTION_MAP,
  SHORTCUT_ACTIONS,
  SHORTCUT_GROUPS,
  canonicalHotKeyCombo,
  findHotKeyConflict,
  formatHotKeyBinding,
  isBindingSameAsDefault,
  parseKeyboardEventToHotKey,
  resolveEffectiveBinding,
  sanitizeHotKeyBindings,
} from '../shared/hotkey-bindings.mjs'

export function ShortcutsSettingsPanel({
  status,
  loading = false,
  busy = false,
  error = '',
  notice = '',
  onRefresh,
  onUpdateConfig,
  onAction,
  onOpenDshShortcuts,
}) {
  const [recordingId, setRecordingId] = useState('')
  const [recordError, setRecordError] = useState('')
  const [pendingConflict, setPendingConflict] = useState(null)

  const st = status || {}
  const cfg = st.config || {}
  const savedOverrides = sanitizeHotKeyBindings(cfg.hotkeyBindings || {})
  const liveStatuses = st.hotkeyStatuses && typeof st.hotkeyStatuses === 'object' ? st.hotkeyStatuses : {}
  const supported = st.supported !== false

  const applyOverrides = async (nextOverrides) => {
    setRecordError('')
    setPendingConflict(null)
    await onUpdateConfig?.({ hotkeyBindings: sanitizeHotKeyBindings(nextOverrides) })
  }

  useEffect(() => {
    if (!recordingId) return undefined
    const handleKeyDown = (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (typeof e.stopImmediatePropagation === 'function') {
        e.stopImmediatePropagation()
      }
      if (e.repeat) return
      const parsed = parseKeyboardEventToHotKey(e)
      if (parsed.kind === 'ignore') return
      if (parsed.kind === 'cancel') {
        setRecordingId('')
        setRecordError('')
        setPendingConflict(null)
        return
      }
      if (parsed.kind === 'error') {
        setRecordError(parsed.message)
        return
      }
      const nextBinding = parsed.binding
      const action = SHORTCUT_ACTION_MAP.get(recordingId)
      if (!action) {
        setRecordingId('')
        return
      }
      const conflictAction = findHotKeyConflict(recordingId, nextBinding, savedOverrides)
      if (conflictAction) {
        setRecordError('')
        setPendingConflict({
          targetId: recordingId,
          targetLabel: action.label,
          conflictId: conflictAction.id,
          conflictLabel: conflictAction.label,
          binding: nextBinding,
        })
        return
      }
      const nextMap = { ...savedOverrides }
      if (canonicalHotKeyCombo(nextBinding) === canonicalHotKeyCombo(action.defaultBinding)) {
        delete nextMap[recordingId]
      } else {
        nextMap[recordingId] = nextBinding
      }
      setRecordingId('')
      void applyOverrides(nextMap)
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [recordingId, savedOverrides])

  const handleDelete = (actionId) => {
    setRecordingId('')
    const nextMap = {
      ...savedOverrides,
      [actionId]: { key: '', modifiers: [], disabled: true },
    }
    void applyOverrides(nextMap)
  }

  const handleResetOne = (actionId) => {
    setRecordingId('')
    const nextMap = { ...savedOverrides }
    delete nextMap[actionId]
    void applyOverrides(nextMap)
  }

  const handleReplaceConflict = () => {
    if (!pendingConflict) return
    const { targetId, conflictId, binding } = pendingConflict
    const action = SHORTCUT_ACTION_MAP.get(targetId)
    const nextMap = { ...savedOverrides }
    nextMap[conflictId] = { key: '', modifiers: [], disabled: true }
    if (action && canonicalHotKeyCombo(binding) === canonicalHotKeyCombo(action.defaultBinding)) {
      delete nextMap[targetId]
    } else {
      nextMap[targetId] = binding
    }
    setRecordingId('')
    void applyOverrides(nextMap)
  }

  const summary = SHORTCUT_ACTIONS.reduce(
    (acc, action) => {
      const group = SHORTCUT_GROUPS.find((g) => g.id === action.group)
      const groupOn = group ? cfg[group.toggleKey] !== false : true
      const effective = resolveEffectiveBinding(action.id, savedOverrides)
      const isDefault = isBindingSameAsDefault(action.id, savedOverrides)
      const live = liveStatuses[action.id]
      if (effective.disabled) acc.disabled += 1
      else if (groupOn && (!live || live.active)) acc.active += 1
      if (!isDefault) acc.custom += 1
      if (live?.registrationFailed) acc.conflicts += 1
      return acc
    },
    { active: 0, custom: 0, disabled: 0, conflicts: 0 },
  )

  const hasAnyOverride = Object.keys(savedOverrides).length > 0

  return (
    <div className="uaw-settings-stack" data-shortcuts-settings-panel="">
      {error && (
        <div className="uaw-settings-alert is-error" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="uaw-settings-alert is-info" role="status">
          {notice}
        </div>
      )}
      {!supported && (
        <div className="uaw-settings-alert is-warn" role="status">
          当前平台不支持注册 macOS 全局快捷键；下方仍保留内置快捷键速查与配置说明。
        </div>
      )}
      {supported && !st.running && !loading && (
        <div className="uaw-settings-alert is-warn" role="status">
          Siling 桌面应用当前未运行；此处修改与删除仍会保存到 <code>~/.siling.json</code>，下次启动后自动生效。
        </div>
      )}
      {recordError && (
        <div className="uaw-settings-alert is-error" role="alert" data-shortcut-error="">
          <span>{recordError}</span>
          <button
            type="button"
            className="uaw-mini-btn"
            onClick={() => setRecordError('')}
          >
            知道了
          </button>
        </div>
      )}
      {pendingConflict && (
        <div className="uaw-settings-alert is-warn" role="alert" data-shortcut-conflict="">
          <span>
            <kbd className="uaw-shortcut-kbd">{formatHotKeyBinding(pendingConflict.binding)}</kbd> 当前已被「
            <strong>{pendingConflict.conflictLabel}</strong>」使用。是否解绑对方并改绑到「
            <strong>{pendingConflict.targetLabel}</strong>」？
          </span>
          <div className="uaw-clipper-quick-actions">
            <button
              type="button"
              className="uaw-mini-btn is-primary"
              data-shortcut-conflict-replace=""
              disabled={busy}
              onClick={handleReplaceConflict}
            >
              替换冲突并绑定
            </button>
            <button
              type="button"
              className="uaw-mini-btn"
              onClick={() => {
                setPendingConflict(null)
                setRecordingId('')
              }}
            >
              取消
            </button>
          </div>
        </div>
      )}

      <section className="uaw-settings-card">
        <div className="uaw-settings-card-head">
          <div className="uaw-settings-sec-header">
            <div className="uaw-settings-sec-row">
              <strong>全局快捷键总览与管理</strong>
              <span className="uaw-settings-pill is-accent">生效 {summary.active}</span>
              {summary.custom > 0 && <span className="uaw-settings-pill">已改 {summary.custom}</span>}
              {summary.disabled > 0 && <span className="uaw-settings-pill">已删除 {summary.disabled}</span>}
              {summary.conflicts > 0 && <span className="uaw-settings-pill is-danger">注册失败 {summary.conflicts}</span>}
            </div>
            <p>
              点击「修改」后直接按下新组合键即可保存（按 Esc 取消录制）；点击「删除」可彻底解除该快捷键。原易误触的 <code>⌘X×2</code> 双击快捷键已移除，全部修改实时写入 <code>~/.siling.json</code>。
            </p>
          </div>
          <div className="uaw-clipper-quick-actions">
            {hasAnyOverride && (
              <button
                type="button"
                className="uaw-mini-btn"
                disabled={busy || !supported}
                data-shortcut-reset-all=""
                onClick={() => {
                  setRecordingId('')
                  void applyOverrides({})
                }}
              >
                全部恢复默认
              </button>
            )}
            <button
              type="button"
              className="uaw-mini-btn"
              disabled={loading || busy}
              onClick={() => onRefresh?.()}
            >
              <RefreshIcon size={12} className={loading ? 'uaw-spin-svg' : ''} />
              <span>刷新</span>
            </button>
          </div>
        </div>
        {st.running && (st.accessibilityTrusted === false || st.screenRecordingTrusted === false) && (
          <div className="uaw-clipper-action-bar">
            {st.accessibilityTrusted === false && (
              <button
                type="button"
                className="uaw-mini-btn"
                disabled={busy}
                onClick={() => onAction?.('openAccessibilitySettings')}
              >
                授权「辅助功能」（解锁划词 / 自动粘贴）↗
              </button>
            )}
            {st.screenRecordingTrusted === false && (
              <button
                type="button"
                className="uaw-mini-btn"
                disabled={busy}
                onClick={() => onAction?.('openScreenRecordingSettings')}
              >
                授权「屏幕录制」（解锁框选截屏）↗
              </button>
            )}
          </div>
        )}
      </section>

      {SHORTCUT_GROUPS.map((group) => {
        const groupEnabled = cfg[group.toggleKey] !== false
        const actions = SHORTCUT_ACTIONS.filter((a) => a.group === group.id)
        return (
          <section key={group.id} className="uaw-settings-card" data-shortcut-group={group.id}>
            <div className="uaw-settings-card-head">
              <div className="uaw-settings-sec-header">
                <strong>{group.title}</strong>
                <p>{group.desc}</p>
              </div>
              <label className="uaw-switch-wrap" title={`启用或暂停「${group.title}」分组热键`}>
                <input
                  type="checkbox"
                  className="uaw-switch-input"
                  checked={groupEnabled}
                  disabled={busy || !supported}
                  data-shortcut-group-toggle={group.id}
                  onChange={(e) => onUpdateConfig?.({ [group.toggleKey]: e.target.checked })}
                />
                <span className="uaw-switch-track" aria-hidden="true">
                  <span className="uaw-switch-thumb" />
                </span>
              </label>
            </div>

            <div className="uaw-shortcut-list">
              {actions.map((action) => {
                const effective = resolveEffectiveBinding(action.id, savedOverrides)
                const isDefault = isBindingSameAsDefault(action.id, savedOverrides)
                const isRecording = recordingId === action.id
                const live = liveStatuses[action.id]
                const conflictOwner = live?.conflictWith ? SHORTCUT_ACTION_MAP.get(live.conflictWith) : null

                let statusBadge = null
                if (effective.disabled) {
                  statusBadge = <span className="uaw-shortcut-badge is-muted">已删除</span>
                } else if (!groupEnabled) {
                  statusBadge = <span className="uaw-shortcut-badge is-muted">分组已暂停</span>
                } else if (live?.registrationFailed) {
                  statusBadge = (
                    <span className="uaw-shortcut-badge is-danger">
                      {conflictOwner ? `与「${conflictOwner.label}」冲突` : '注册失败（可能被系统占用）'}
                    </span>
                  )
                } else if (st.running && live?.active) {
                  statusBadge = <span className="uaw-shortcut-badge is-ok">生效中</span>
                }

                const permBadge =
                  action.permission === 'accessibility'
                    ? st.running && st.accessibilityTrusted === false
                      ? '待授辅助功能'
                      : '需辅助功能'
                    : action.permission === 'accessibility_optional'
                      ? '部分需辅助功能'
                      : action.permission === 'screen_recording'
                        ? st.running && st.screenRecordingTrusted === false
                          ? '待授屏幕录制'
                          : '需屏幕录制'
                        : ''

                return (
                  <div
                    key={action.id}
                    className={'uaw-shortcut-row' + (isRecording ? ' is-recording' : '') + (effective.disabled ? ' is-disabled' : '')}
                    data-shortcut-row={action.id}
                  >
                    <div className="uaw-shortcut-info">
                      <div className="uaw-shortcut-title-row">
                        <strong>{action.label}</strong>
                        {!isDefault && !effective.disabled && <span className="uaw-shortcut-badge is-custom">已自定义</span>}
                        {statusBadge}
                        {permBadge && <span className="uaw-shortcut-badge is-perm">{permBadge}</span>}
                      </div>
                      <small>
                        {action.desc}
                        {!isDefault ? `（默认：${formatHotKeyBinding(action.defaultBinding)}）` : ''}
                      </small>
                    </div>

                    <div className="uaw-shortcut-controls">
                      {isRecording ? (
                        <button
                          type="button"
                          className="uaw-shortcut-key-btn is-recording"
                          data-shortcut-recording={action.id}
                          onClick={() => {
                            setRecordingId('')
                            setRecordError('')
                            setPendingConflict(null)
                          }}
                        >
                          请按新快捷键…（Esc 取消）
                        </button>
                      ) : (
                        <kbd
                          className={'uaw-shortcut-kbd' + (effective.disabled ? ' is-empty' : '')}
                          data-shortcut-value={action.id}
                        >
                          {formatHotKeyBinding(effective)}
                        </kbd>
                      )}

                      <button
                        type="button"
                        className="uaw-mini-btn"
                        disabled={busy || !supported}
                        data-shortcut-edit={action.id}
                        onClick={() => {
                          setRecordError('')
                          setPendingConflict(null)
                          setRecordingId(isRecording ? '' : action.id)
                        }}
                      >
                        {isRecording ? '取消' : '修改'}
                      </button>

                      {!effective.disabled && (
                        <button
                          type="button"
                          className="uaw-mini-btn is-danger-soft"
                          disabled={busy || !supported}
                          data-shortcut-delete={action.id}
                          title="删除并解绑此快捷键"
                          onClick={() => handleDelete(action.id)}
                        >
                          删除
                        </button>
                      )}

                      {!isDefault && (
                        <button
                          type="button"
                          className="uaw-mini-btn"
                          disabled={busy || !supported}
                          data-shortcut-reset={action.id}
                          title={`恢复为默认 ${formatHotKeyBinding(action.defaultBinding)}`}
                          onClick={() => handleResetOne(action.id)}
                        >
                          恢复默认
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        )
      })}

      {/* Read-only Built-in Panel & App Shortcuts Reference */}
      <section className="uaw-settings-card" data-shortcut-builtins="">
        <div className="uaw-settings-card-head">
          <div className="uaw-settings-sec-header">
            <strong>应用内与面板快捷键（固定内置，仅速查）</strong>
            <p>以下快捷键仅在对应窗口或浮窗获得焦点时生效，不会全局抢占其他软件；DSH 底层编辑器快捷键可点击右侧跳转。</p>
          </div>
          {onOpenDshShortcuts && (
            <button
              type="button"
              className="uaw-mini-btn"
              data-shortcut-open-dsh=""
              onClick={() => onOpenDshShortcuts()}
            >
              DSH 底层快捷键 →
            </button>
          )}
        </div>

        <div className="uaw-shortcut-builtin-grid">
          {BUILTIN_SHORTCUT_GROUPS.map((group) => (
            <div key={group.id} className="uaw-shortcut-builtin-card">
              <strong>{group.title}</strong>
              <small className="uaw-shortcut-builtin-desc">{group.desc}</small>
              <ul className="uaw-shortcut-builtin-list">
                {group.items.map((item) => (
                  <li key={`${group.id}-${item.keys}`}>
                    <kbd className="uaw-shortcut-kbd is-compact">{item.keys}</kbd>
                    <span>{item.label}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}
