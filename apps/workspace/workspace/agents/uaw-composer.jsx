/**
 * Native DeepSeek Harness Composer Card adapted for Codex CLI & Antigravity.
 *
 * Replicates DSH `InputBar.module.css` pixel-for-pixel while unifying controls:
 * - Rounded-28px (`--dsw-radius-panel`) floating card with `--dsw-elevation-soft`
 * - Clean borderless textarea with `@` workspace file & `/` native slash command popovers
 * - Single minimal toolbar row:
 *   Left: circular 32px `+` menu button + ONE unified Permission selector (`data-uaw-select="permission"`)
 *   Right: ONE Codex-style Model + Reasoning Effort slider (`data-uaw-select="model-effort"`)
 *          + optional Steer pill + circular 32px `↑` / `■` button
 */

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createImeCompositionTracker, isImeComposingEvent } from '../shell/ime-guard.mjs'
import { uawRpc, uawUploadFile } from './uaw-api.mjs'
import { compactOptionLabel } from './uaw-menu-select.jsx'
import { ModelEffortPicker, WebModelEffortPicker } from './uaw-model-effort.jsx'
import {
  ArrowUpIcon,
  AtSignIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  GlobeIcon,
  PaperclipIcon,
  PlusIcon,
  ShieldIcon,
  SlashIcon,
  SparklesIcon,
  StopSquareIcon,
} from './uaw-icons.jsx'

function findMatchingOption(options, candidates) {
  for (const id of candidates) {
    const found = options.find((o) => o.id === id)
    if (found) return found.id
  }
  return ''
}

function buildQuickPresets(sandboxes, modes) {
  if (!sandboxes.length || !modes.length) return []
  const askMode = findMatchingOption(modes, ['on-request', 'untrusted'])
  const autoMode = findMatchingOption(modes, ['on-failure', 'never'])
  const neverMode = findMatchingOption(modes, ['never', 'on-failure'])

  const specs = [
    {
      id: 'readonly-safe',
      label: '只读安全',
      sub: '仅读代码 · 变更询问',
      sandbox: findMatchingOption(sandboxes, ['read-only']),
      mode: askMode,
      tone: 'safe',
    },
    {
      id: 'standard-collab',
      label: '标准协作',
      sub: '工作区可写 · 按需审批',
      sandbox: findMatchingOption(sandboxes, ['workspace-write']),
      mode: askMode,
      tone: 'default',
    },
    {
      id: 'auto-workspace',
      label: '自动工作区',
      sub: '工作区可写 · 自动执行',
      sandbox: findMatchingOption(sandboxes, ['workspace-write']),
      mode: autoMode,
      tone: 'accent',
    },
    {
      id: 'full-access',
      label: '完全访问',
      sub: '无沙箱限制 · 谨慎使用',
      sandbox: findMatchingOption(sandboxes, ['danger-full-access']),
      mode: neverMode || askMode,
      tone: 'danger',
    },
  ]

  const seen = new Set()
  return specs.filter((p) => {
    if (!p.sandbox || !p.mode) return false
    const key = `${p.sandbox}::${p.mode}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function PermissionPicker({
  sandboxes = [],
  sandbox = '',
  modes = [],
  mode = '',
  nativePermissionSummary = '',
  permissionUnified = false,
  disabled = false,
  placement = 'top',
  align = 'start',
  onSandboxChange,
  onModeChange,
  onPermissionChange,
}) {
  const [open, setOpen] = useState(false)
  const [resolvedPlacement, setResolvedPlacement] = useState(placement)
  const [popMaxHeight, setPopMaxHeight] = useState(null)
  const wrapRef = useRef(null)
  const triggerRef = useRef(null)
  const popId = useId()

  const canSandbox = sandboxes.length > 0 && Boolean(onSandboxChange || onPermissionChange)
  const canMode = modes.length > 0 && Boolean(onModeChange || onPermissionChange)

  const activeSandbox = useMemo(
    () => (canSandbox ? sandboxes.find((o) => o.id === sandbox) || sandboxes[0] || null : null),
    [canSandbox, sandboxes, sandbox],
  )
  const activeMode = useMemo(
    () => (canMode ? modes.find((o) => o.id === mode) || modes[0] || null : null),
    [canMode, modes, mode],
  )

  const presets = useMemo(
    () => (canSandbox && canMode ? buildQuickPresets(sandboxes, modes) : []),
    [canSandbox, canMode, sandboxes, modes],
  )

  const computeLayout = () => {
    const el = wrapRef.current
    if (!el || typeof window === 'undefined') return { dir: placement, maxH: null }
    const rect = el.getBoundingClientRect()
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - 16)
    const spaceAbove = Math.max(0, rect.top - 52)
    const needed = canSandbox && canMode ? 360 : 250
    let dir = placement
    if (placement === 'bottom' && spaceBelow < needed && spaceAbove > spaceBelow) dir = 'top'
    else if (placement === 'top' && spaceAbove < needed && spaceBelow > spaceAbove) dir = 'bottom'
    const avail = dir === 'top' ? spaceAbove : spaceBelow
    return { dir, maxH: Math.max(210, Math.floor(Math.min(440, avail))) }
  }

  useEffect(() => {
    setResolvedPlacement(placement)
  }, [placement])

  useEffect(() => {
    if (!open) return
    const onDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setOpen(false)
      }
    }
    const onKey = (e) => {
      if (isImeComposingEvent(e)) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  if (!canSandbox && !canMode) return null

  const sandboxShort = activeSandbox ? compactOptionLabel(activeSandbox.name || activeSandbox.label || activeSandbox.id) : ''
  const modeShort = activeMode ? compactOptionLabel(activeMode.name || activeMode.label || activeMode.id) : ''

  const triggerLabel =
    canSandbox && canMode
      ? `${sandboxShort} · ${modeShort}`
      : canMode
        ? modeShort
        : sandboxShort

  const isDanger =
    activeSandbox?.id === 'danger-full-access' ||
    /danger|bypass|full[-_]?access/i.test(String(activeMode?.id || ''))

  const triggerTooltip = [
    activeMode ? `权限模式：${activeMode.name || activeMode.id}` : '',
    nativePermissionSummary || (activeSandbox ? `沙箱：${activeSandbox.name || activeSandbox.id}` : ''),
  ]
    .filter(Boolean)
    .join(' · ')

  const applyDual = (nextSandbox, nextMode) => {
    if (onPermissionChange) {
      onPermissionChange({ sandbox: nextSandbox, mode: nextMode, permissionProfile: nextMode })
      return
    }
    if (nextSandbox && nextSandbox !== (activeSandbox?.id || sandbox)) {
      onSandboxChange?.(nextSandbox)
    }
    if (nextMode && nextMode !== (activeMode?.id || mode)) {
      onModeChange?.(nextMode)
    }
  }

  const applySandbox = (nextSandbox) => {
    if (onSandboxChange) onSandboxChange(nextSandbox)
    else onPermissionChange?.({ sandbox: nextSandbox })
  }

  const applyMode = (nextMode) => {
    if (onPermissionChange) onPermissionChange({ mode: nextMode, permissionProfile: nextMode })
    else onModeChange?.(nextMode)
  }

  const currentSummary = [activeSandbox?.description, activeMode?.description].filter(Boolean).join(' · ')

  return (
    <div className="uaw-select-wrap uaw-perm-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={
          'uaw-ghost-select uaw-perm-trigger' +
          (open ? ' is-open' : '') +
          (isDanger ? ' is-danger' : '')
        }
        aria-label="权限与执行策略"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        data-uaw-select="permission"
        disabled={disabled}
        title={triggerTooltip || '权限与执行策略'}
        onClick={() => {
          if (disabled) return
          setOpen((prev) => {
            const next = !prev
            if (next) {
              const { dir, maxH } = computeLayout()
              setResolvedPlacement(dir)
              setPopMaxHeight(maxH)
            }
            return next
          })
        }}
      >
        <ShieldIcon size={14} className="uaw-ghost-select-ic uaw-perm-shield" />
        <span className="uaw-ghost-select-text uaw-perm-label">{triggerLabel}</span>
        <ChevronDownIcon size={12} className={'uaw-ghost-select-chev' + (open ? ' is-open' : '')} />
      </button>

      {open && (
        <div
          id={popId}
          role="dialog"
          aria-label="权限与执行策略"
          data-uaw-popover="permission"
          style={popMaxHeight ? { '--uaw-perm-max-h': `${popMaxHeight}px` } : undefined}
          className={
            'uaw-menu-pop uaw-select-pop uaw-perm-pop' +
            (canSandbox && canMode ? ' is-dual' : ' is-single') +
            (resolvedPlacement === 'top' ? ' is-top' : ' is-bottom') +
            (align === 'end' ? ' is-end' : ' is-start')
          }
        >
          {canSandbox && canMode ? (
            <>
              {/* Quick Presets Grid */}
              {presets.length > 0 && (
                <div className="uaw-perm-section">
                  <div className="uaw-menu-group-label uaw-perm-heading">权限预设</div>
                  <div className="uaw-perm-preset-grid">
                    {presets.map((preset) => {
                      const isActive =
                        (activeSandbox?.id || sandbox) === preset.sandbox &&
                        (activeMode?.id || mode) === preset.mode
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          data-permission-preset={preset.id}
                          aria-pressed={isActive}
                          className={
                            'uaw-perm-preset' +
                            (isActive ? ' is-active' : '') +
                            (preset.tone === 'danger' ? ' is-danger' : '')
                          }
                          onClick={() => {
                            applyDual(preset.sandbox, preset.mode)
                            setOpen(false)
                          }}
                        >
                          <div className="uaw-perm-preset-top">
                            <strong>{preset.label}</strong>
                            {isActive && <CheckIcon size={13} className="uaw-perm-preset-check" />}
                          </div>
                          <small>{preset.sub}</small>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}

              <div className="uaw-menu-sep" />

              {/* Fine-grained Native Controls: File Sandbox + Approval Policy */}
              <div className="uaw-perm-fine">
                <div className="uaw-perm-row">
                  <span className="uaw-perm-row-label">文件沙箱</span>
                  <div className="uaw-perm-pills" role="radiogroup" aria-label="文件沙箱">
                    {sandboxes.map((opt) => {
                      const selected = opt.id === (activeSandbox?.id || sandbox)
                      const label = compactOptionLabel(opt.name || opt.label || opt.id)
                      const dangerOpt = opt.id === 'danger-full-access'
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          data-sandbox-value={opt.id}
                          title={opt.description || opt.name || opt.id}
                          className={
                            'uaw-perm-pill' +
                            (selected ? ' is-active' : '') +
                            (dangerOpt ? ' is-danger' : '')
                          }
                          onClick={() => applySandbox(opt.id)}
                        >
                          {label}
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="uaw-perm-row">
                  <span className="uaw-perm-row-label">审批策略</span>
                  <div className="uaw-perm-pills" role="radiogroup" aria-label="审批策略">
                    {modes.map((opt) => {
                      const selected = opt.id === (activeMode?.id || mode)
                      const label = compactOptionLabel(opt.name || opt.label || opt.id)
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          data-mode-value={opt.id}
                          title={opt.description || opt.name || opt.id}
                          className={'uaw-perm-pill' + (selected ? ' is-active' : '')}
                          onClick={() => applyMode(opt.id)}
                        >
                          {label}
                        </button>
                      )
                    })}
                  </div>
                </div>

                {currentSummary && <div className="uaw-perm-summary">{currentSummary}</div>}
              </div>
            </>
          ) : canMode ? (
            /* Unified Permission & Execution Mode Selector (shared identically by Codex, Antigravity & DSH) */
            <>
              <div className="uaw-perm-header-row">
                <div className="uaw-menu-group-label">权限与执行模式</div>
                {permissionUnified && <span className="uaw-perm-unified-tag">统一权限</span>}
              </div>
              <div className="uaw-select-pop-scroll" role="listbox" aria-label="权限与执行模式">
                {modes.map((opt) => {
                  const selected = opt.id === (activeMode?.id || mode)
                  const label = compactOptionLabel(opt.name || opt.label || opt.id)
                  const dangerOpt = opt.tone === 'danger' || /danger|bypass|full[-_]?access/i.test(String(opt.id || ''))
                  const toneCls = opt.tone ? ` is-tone-${opt.tone}` : ''
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-option-value={opt.id}
                      data-mode-value={opt.id}
                      className={
                        'uaw-menu-item uaw-select-opt uaw-perm-opt' +
                        (selected ? ' is-selected' : '') +
                        (dangerOpt ? ' is-danger' : '')
                      }
                      onClick={() => {
                        applyMode(opt.id)
                        setOpen(false)
                      }}
                    >
                      <span className={'uaw-perm-tone-dot' + toneCls} aria-hidden="true" />
                      <div className="uaw-menu-item-copy">
                        <strong>{label}</strong>
                        {opt.description && <small>{opt.description}</small>}
                      </div>
                      {selected && <CheckIcon size={14} className="uaw-menu-check" />}
                    </button>
                  )
                })}
              </div>
              {nativePermissionSummary && (
                <div className="uaw-perm-native-foot" title={nativePermissionSummary}>
                  {nativePermissionSummary}
                </div>
              )}
            </>
          ) : (
            /* Sandbox-only Provider */
            <>
              <div className="uaw-menu-group-label">文件沙箱权限</div>
              <div className="uaw-select-pop-scroll" role="listbox" aria-label="文件沙箱权限">
                {sandboxes.map((opt) => {
                  const selected = opt.id === (activeSandbox?.id || sandbox)
                  const label = compactOptionLabel(opt.name || opt.label || opt.id)
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-option-value={opt.id}
                      data-sandbox-value={opt.id}
                      className={'uaw-menu-item uaw-select-opt' + (selected ? ' is-selected' : '')}
                      onClick={() => {
                        applySandbox(opt.id)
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
            </>
          )}
        </div>
      )}
    </div>
  )
}

export function UawComposer({
  variant = 'docked', // 'hero' | 'docked'
  compact = false,
  providerMeta,
  session,
  config = null,
  onWebConfigApplied,
  selectedModel = '',
  selectedEffort = '',
  selectedMode = '',
  selectedSandbox = '',
  showModeInBar: _showModeInBar = false,
  onSelectModel,
  onSelectEffort,
  onSelectMode,
  onSelectSandbox,
  onModeChange,
  onSandboxChange,
  onPermissionChange,
  onOpenConsult,
  onOpenBridgeSettings,
  consultAvailable = true,
  draftText = '',
  onDraftChange,
  onSend,
  onSteer,
  onInterrupt,
  disabled = false,
  allowReplyWhileWaiting = false,
  placeholder = '',
  inputRef = null,
}) {
  const [attachments, setAttachments] = useState([])
  const [references, setReferences] = useState([])
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState('')
  const [webConfigBusy, setWebConfigBusy] = useState(false)
  const [sending, setSending] = useState(false)
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)

  // `@` file search & `/` slash command popovers
  const [atQuery, setAtQuery] = useState(null)
  const [atItems, setAtItems] = useState([])
  const [slashQuery, setSlashQuery] = useState(null)
  const [activeIndex, setActiveIndex] = useState(0)

  const textareaRef = useRef(null)
  const fileInputRef = useRef(null)
  const plusWrapRef = useRef(null)
  const imeRef = useRef(null)
  if (!imeRef.current) imeRef.current = createImeCompositionTracker()
  const ime = imeRef.current

  const isRunning =
    session?.status === 'running' ||
    session?.status === 'waiting_approval' ||
    (session?.status === 'waiting_input' && !allowReplyWhileWaiting)
  const caps = providerMeta?.capabilities || {}
  const isChatGptWeb =
    (session?.providerId || providerMeta?.id) === 'chatgpt-web' ||
    Boolean(caps.bidirectionalWebBridge)
  const webBridgeConnected = Boolean(providerMeta?.status?.bridgeConnected)
  const webOpenTabCount = Number(providerMeta?.status?.openTabCount || 0)
  const commands = Array.isArray(session?.commands) ? session.commands : []

  const filteredCommands =
    slashQuery !== null
      ? commands.filter(
          (c) =>
            c.name?.toLowerCase().includes(slashQuery.toLowerCase()) ||
            c.description?.toLowerCase().includes(slashQuery.toLowerCase()),
        )
      : []

  // Close `+` menu on outside click
  useEffect(() => {
    if (!plusMenuOpen) return
    const onDocClick = (e) => {
      if (plusWrapRef.current && !plusWrapRef.current.contains(e.target)) {
        setPlusMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [plusMenuOpen])

  // Auto-size textarea cleanly like DSH InputBar
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const minH = variant === 'hero' ? 54 : 30
    el.style.height = `${Math.max(minH, Math.min(el.scrollHeight, 200))}px`
  }, [draftText, variant])

  useEffect(() => {
    if (atQuery === null || !session?.cwd) {
      setAtItems([])
      return
    }
    let alive = true
    const timer = setTimeout(() => {
      uawRpc('files.search', {
        cwd: session.cwd,
        query: atQuery,
        targetId: session.targetId || 'local',
      })
        .then((res) => {
          if (alive) {
            setAtItems(res.items || [])
            setActiveIndex(0)
          }
        })
        .catch(() => {
          if (alive) setAtItems([])
        })
    }, 120)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [atQuery, session?.cwd, session?.targetId])

  const handleTextChange = (val) => {
    onDraftChange?.(val)
    const cursor = textareaRef.current?.selectionStart ?? val.length
    const prefix = val.slice(0, cursor)

    const atMatch = /(?:^|\s)@([^\s@]{0,60})$/.exec(prefix)
    if (atMatch) {
      setAtQuery(atMatch[1])
      setSlashQuery(null)
      return
    }
    setAtQuery(null)

    if (commands.length > 0 && /^\/([^\s]*)$/.test(prefix)) {
      setSlashQuery(prefix.slice(1))
      setActiveIndex(0)
    } else {
      setSlashQuery(null)
    }
  }

  const pickFileRef = useCallback(
    (item) => {
      const val = draftText || ''
      const cursor = textareaRef.current?.selectionStart ?? val.length
      const prefix = val.slice(0, cursor).replace(/@([^\s@]{0,60})$/, '')
      const suffix = val.slice(cursor)
      onDraftChange?.(`${prefix}${suffix}`.trimStart())
      setReferences((prev) => (prev.some((r) => r.path === item.path) ? prev : [...prev, item]))
      setAtQuery(null)
      setAtItems([])
      textareaRef.current?.focus()
    },
    [draftText, onDraftChange],
  )

  const pickSlashCommand = useCallback(
    (cmd) => {
      onDraftChange?.(`/${cmd.name} `)
      setSlashQuery(null)
      textareaRef.current?.focus()
    },
    [onDraftChange],
  )

  const handleUploadFiles = async (fileList) => {
    const files = [...(fileList || [])]
    if (!files.length) return
    setUploading(true)
    setUploadError('')
    try {
      const uploaded = []
      for (const file of files.slice(0, 6)) {
        const res = await uawUploadFile(file)
        uploaded.push(res)
      }
      setAttachments((prev) => [...prev, ...uploaded])
    } catch (err) {
      setUploadError(err.message)
    } finally {
      setUploading(false)
    }
  }

  const hasContent = Boolean((draftText || '').trim() || attachments.length > 0 || references.length > 0)

  const submit = async (asSteer = false) => {
    const text = (draftText || '').trim()
    if ((!text && attachments.length === 0 && references.length === 0) || sending || uploading || disabled || (isChatGptWeb && webConfigBusy)) return
    setSending(true)
    setUploadError('')
    try {
      const payload = { text, attachments, references }
      if (asSteer) await onSteer?.(payload)
      else await onSend?.(payload)
      onDraftChange?.('')
      setAttachments([])
      setReferences([])
      setAtQuery(null)
      setSlashQuery(null)
    } catch (err) {
      setUploadError(err.message)
    } finally {
      setSending(false)
    }
  }

  const handleKeyDown = (e) => {
    if (ime.shouldIgnoreKeyDown(e)) return

    if (atQuery !== null && atItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setActiveIndex((i) => (i + 1) % atItems.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setActiveIndex((i) => (i - 1 + atItems.length) % atItems.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pickFileRef(atItems[activeIndex] || atItems[0])
        return
      }
      if (e.key === 'Escape') {
        setAtQuery(null)
        return
      }
    }

    if (slashQuery !== null && filteredCommands.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setActiveIndex((i) => (i + 1) % filteredCommands.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setActiveIndex((i) => (i - 1 + filteredCommands.length) % filteredCommands.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pickSlashCommand(filteredCommands[activeIndex] || filteredCommands[0])
        return
      }
      if (e.key === 'Escape') {
        setSlashQuery(null)
        return
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (isRunning && caps.steerWhileRunning) {
        void submit(true)
      } else if (!isRunning) {
        void submit(false)
      }
    }
  }

  const models = config?.models || []
  const efforts = config?.efforts || []
  const modes = config?.modes || []
  const sandboxes = config?.sandboxes || []

  const effectiveModeHandler = onSelectMode || onModeChange
  const effectiveSandboxHandler = onSelectSandbox || onSandboxChange
  const menuPlacement = variant === 'hero' ? 'bottom' : 'top'

  return (
    <div
      className={'uaw-composer-card' + (variant === 'hero' ? ' is-hero' : '') + (compact ? ' is-compact' : '')}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault()
        if (e.dataTransfer?.files?.length) void handleUploadFiles(e.dataTransfer.files)
      }}
    >
      {/* `@` File & `/` Slash Command Autocomplete Popovers */}
      {atQuery !== null && atItems.length > 0 && (
        <div className="uaw-autocomplete" role="listbox" aria-label="引用工作区文件">
          <div className="uaw-autocomplete-head">引用文件 @{atQuery || ''}</div>
          {atItems.slice(0, 10).map((item, idx) => (
            <button
              key={item.path}
              type="button"
              className={'uaw-autocomplete-row' + (idx === activeIndex ? ' is-active' : '')}
              onClick={() => pickFileRef(item)}
            >
              <strong>{item.name}</strong>
              <span>{item.path}</span>
            </button>
          ))}
        </div>
      )}

      {slashQuery !== null && filteredCommands.length > 0 && (
        <div className="uaw-autocomplete" role="listbox" aria-label="原生斜杠命令">
          <div className="uaw-autocomplete-head">{providerMeta?.shortName} 原生命令</div>
          {filteredCommands.slice(0, 10).map((cmd, idx) => (
            <button
              key={cmd.name}
              type="button"
              className={'uaw-autocomplete-row' + (idx === activeIndex ? ' is-active' : '')}
              onClick={() => pickSlashCommand(cmd)}
            >
              <strong>/{cmd.name}</strong>
              <span>{cmd.description}</span>
            </button>
          ))}
        </div>
      )}

      {/* Attached files & `@` references */}
      {(references.length > 0 || attachments.length > 0) && (
        <div className="uaw-composer-chips">
          {references.map((ref) => (
            <span key={ref.path} className="uaw-chip">
              <span>@{ref.path}</span>
              <button
                type="button"
                aria-label={'移除 ' + ref.path}
                onClick={() => setReferences((prev) => prev.filter((r) => r.path !== ref.path))}
              >
                <CloseIcon size={11} />
              </button>
            </span>
          ))}
          {attachments.map((att) => (
            <span key={att.id} className="uaw-chip is-att">
              {att.isImage && att.assetUrl && <img src={att.assetUrl} alt={att.name} className="uaw-chip-thumb" />}
              <span>{att.name}</span>
              <button
                type="button"
                aria-label={'移除 ' + att.name}
                onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
              >
                <CloseIcon size={11} />
              </button>
            </span>
          ))}
        </div>
      )}

      {uploadError && (
        <div className="uaw-composer-err" role="alert">
          {uploadError}
        </div>
      )}

      <textarea
        ref={(el) => {
          textareaRef.current = el
          if (typeof inputRef === 'function') inputRef(el)
          else if (inputRef && typeof inputRef === 'object') inputRef.current = el
        }}
        data-composer-input=""
        className="uaw-composer-input"
        rows={variant === 'hero' ? 2 : 1}
        disabled={disabled}
        value={draftText}
        placeholder={
          placeholder ||
          (isChatGptWeb
            ? isRunning
              ? 'ChatGPT 网页正在回复中…'
              : '向 Chrome 中已登录的 ChatGPT 网页发消息…'
            : isRunning && caps.steerWhileRunning
              ? `任务运行中：输入补充指令可中途引导 ${providerMeta?.shortName || ''}…`
              : !session?.cwd && variant === 'hero'
                ? `输入问题开启无工作区对话，或在上方选择工作目录协作代码…`
                : `描述你想要构建的内容，/ 调用指令，@ 引用文件`)
        }
        onChange={(e) => handleTextChange(e.target.value)}
        onCompositionStart={ime.onCompositionStart}
        onCompositionUpdate={ime.onCompositionUpdate}
        onCompositionEnd={ime.onCompositionEnd}
        onBlur={ime.reset}
        onKeyDown={handleKeyDown}
        onPaste={(e) => {
          const directFiles = [...(e.clipboardData?.files || [])]
          const itemFiles =
            directFiles.length > 0
              ? directFiles
              : [...(e.clipboardData?.items || [])]
                  .filter((item) => item?.kind === 'file')
                  .map((item) => item.getAsFile?.())
                  .filter(Boolean)
          if (itemFiles.length > 0) {
            e.preventDefault()
            void handleUploadFiles(itemFiles)
          }
        }}
      />

      {/* Exact DSH Bottom Toolbar Row inside Card */}
      <div className="uaw-composer-bar">
        <div className="uaw-composer-left">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) void handleUploadFiles(e.target.files)
              e.target.value = ''
            }}
          />

          <div className="uaw-plus-wrap" ref={plusWrapRef}>
            <button
              type="button"
              className="uaw-composer-add"
              disabled={disabled || uploading}
              aria-label="添加附件或上下文"
              title="添加文件、@ 引用或 / 命令"
              onClick={() => setPlusMenuOpen((v) => !v)}
            >
              <PlusIcon size={16} />
            </button>

            {plusMenuOpen && (
              <div className="uaw-menu-pop uaw-plus-pop" role="menu">
                {!isChatGptWeb && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="uaw-menu-item"
                      onClick={() => {
                        setPlusMenuOpen(false)
                        fileInputRef.current?.click()
                      }}
                    >
                      <PaperclipIcon size={14} />
                      <span>{uploading ? '上传中…' : '上传图片或文件'}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="uaw-menu-item"
                      disabled={!session?.cwd}
                      onClick={() => {
                        setPlusMenuOpen(false)
                        handleTextChange((draftText || '') + ((draftText || '').endsWith(' ') || !draftText ? '@' : ' @'))
                        textareaRef.current?.focus()
                      }}
                    >
                      <AtSignIcon size={14} />
                      <span>引用工作区文件 (@)</span>
                    </button>
                  </>
                )}
                {commands.length > 0 && (
                  <button
                    type="button"
                    role="menuitem"
                    className="uaw-menu-item"
                    onClick={() => {
                      setPlusMenuOpen(false)
                      setSlashQuery('')
                      setAtQuery(null)
                      textareaRef.current?.focus()
                    }}
                  >
                    <SlashIcon size={14} />
                    <span>原生斜杠命令 ({commands.length})</span>
                  </button>
                )}
                {onOpenConsult && consultAvailable && (
                  <button
                    type="button"
                    role="menuitem"
                    className="uaw-menu-item"
                    onClick={() => {
                      setPlusMenuOpen(false)
                      onOpenConsult?.()
                    }}
                  >
                    <SparklesIcon size={14} />
                    <span>跨 Agent 优化 Prompt / 咨询…</span>
                  </button>
                )}
                {isChatGptWeb && onOpenBridgeSettings && (
                  <button
                    type="button"
                    role="menuitem"
                    className="uaw-menu-item"
                    onClick={() => {
                      setPlusMenuOpen(false)
                      onOpenBridgeSettings?.()
                    }}
                  >
                    <GlobeIcon size={14} />
                    <span>配置 Chrome 双向扩展桥接…</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* ChatGPT Web Bidirectional Bridge Status Pill OR Unified Permission Control */}
          {isChatGptWeb ? (
            onOpenBridgeSettings ? (
              <button
                type="button"
                className={
                  'uaw-web-bridge-pill is-clickable ' +
                  (webBridgeConnected ? 'is-online' : 'is-offline')
                }
                data-uaw-web-bridge-pill
                title={
                  providerMeta?.status?.detail ||
                  (webBridgeConnected
                    ? 'Chrome 伴随扩展双向桥接在线，可直接向 chatgpt.com 发消息'
                    : '请点击配置并连接 Chrome v0.4.0 伴随扩展')
                }
                onClick={() => onOpenBridgeSettings?.()}
              >
                <span className={'uaw-dot ' + (webBridgeConnected ? 'is-ready' : 'is-auth_required')} />
                <span>
                  {webBridgeConnected
                    ? webOpenTabCount > 0
                      ? `ChatGPT 网页双向桥接 · ${webOpenTabCount} 标签页`
                      : 'ChatGPT 网页双向桥接'
                    : '请连接 Chrome 扩展'}
                </span>
              </button>
            ) : (
              <span
                className={'uaw-web-bridge-pill ' + (webBridgeConnected ? 'is-online' : 'is-offline')}
                data-uaw-web-bridge-pill
                title={
                  providerMeta?.status?.detail ||
                  (webBridgeConnected
                    ? 'Chrome 伴随扩展双向桥接在线，可直接向 chatgpt.com 发消息'
                    : '请确保 Chrome 已加载 v0.4.0 伴随扩展并保持打开 chatgpt.com 标签页')
                }
              >
                <span className={'uaw-dot ' + (webBridgeConnected ? 'is-ready' : 'is-auth_required')} />
                <span>
                  {webBridgeConnected
                    ? webOpenTabCount > 0
                      ? `ChatGPT 网页双向桥接 · ${webOpenTabCount} 标签页`
                      : 'ChatGPT 网页双向桥接'
                    : '请连接 Chrome 扩展'}
                </span>
              </span>
            )
          ) : (
            <PermissionPicker
              sandboxes={sandboxes}
              sandbox={selectedSandbox}
              modes={modes}
              mode={selectedMode}
              nativePermissionSummary={config?.nativePermissionSummary || ''}
              permissionUnified={Boolean(config?.permissionUnified)}
              disabled={disabled}
              placement={menuPlacement}
              align="start"
              onSandboxChange={effectiveSandboxHandler}
              onModeChange={effectiveModeHandler}
              onPermissionChange={onPermissionChange}
            />
          )}

          {/* Cross-Agent Prompt Optimizer / Consult Trigger */}
          {onOpenConsult && consultAvailable && (
            <button
              type="button"
              className="uaw-ghost-select uaw-consult-trigger"
              data-uaw-open-consult
              disabled={disabled}
              aria-label="跨 Agent 优化 Prompt"
              title="调用另一个 Agent 或引用 ChatGPT 网页上下文优化当前 Prompt"
              onClick={() => onOpenConsult?.()}
            >
              <SparklesIcon size={14} className="uaw-ghost-select-ic uaw-consult-ic" />
              <span className="uaw-consult-trigger-label">优化 Prompt</span>
            </button>
          )}
        </div>

        <div className="uaw-composer-right">
          {/* ONE Codex-style Unified Model + Reasoning Effort Slider (when provider exposes models/efforts) */}
          {isChatGptWeb ? (
            <WebModelEffortPicker key={session?.sessionKey || 'new'} sessionKey={session?.sessionKey}
              initialConfig={config} disabled={disabled || isRunning} placement={menuPlacement}
              onApplied={onWebConfigApplied} onBusyChange={setWebConfigBusy} />
          ) : (
            <ModelEffortPicker
              models={models}
              model={selectedModel}
              efforts={efforts}
              effort={selectedEffort}
              disabled={disabled}
              placement={menuPlacement}
              align="end"
              onModelChange={onSelectModel}
              onEffortChange={onSelectEffort}
            />
          )}

          {/* Mid-turn Steer button (Codex only when running & draft non-empty) */}
          {isRunning && caps.steerWhileRunning && hasContent && (
            <button
              type="button"
              className="uaw-steer-btn"
              disabled={sending || uploading}
              title="在不中断当前执行的情况下发送补充引导 (Steer)"
              onClick={() => void submit(true)}
            >
              引导
            </button>
          )}

          {/* Iconic 32px Circular Primary Action Button (↑ Send / ■ Stop) */}
          {isRunning && caps.interrupt ? (
            <button
              type="button"
              className="uaw-send-btn is-stop"
              aria-label="停止生成"
              title="停止当前执行"
              onClick={onInterrupt}
            >
              <StopSquareIcon size={13} />
            </button>
          ) : (
            <button
              type="button"
              className="uaw-send-btn"
              data-uaw-send
              aria-label="发送消息"
              title="发送 (Enter)"
              disabled={disabled || sending || uploading || isRunning || (isChatGptWeb && webConfigBusy) || !hasContent}
              onClick={() => void submit(false)}
            >
              <ArrowUpIcon size={16} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
