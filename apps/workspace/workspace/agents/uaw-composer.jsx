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

import React, { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { normalizeQuoteList } from '../../agent-hub/quotes.mjs'
import { createImeCompositionTracker, isImeComposingEvent } from '../shared/ime-guard.mjs'
import { prewarmUawSession, uawRpc, uawUploadFile } from './uaw-api.mjs'
import { formatFileSize, validateFilesForUpload } from './uaw-file-drop.mjs'
import { useFileDropZone } from './uaw-file-drop-zone.jsx'
import { UawImageLightbox } from './uaw-image-lightbox.jsx'
import { resolveRenderableImageSrc } from './uaw-image-preview.mjs'
import { compactOptionLabel } from './uaw-menu-select.jsx'
import { ModelEffortPicker, WebModelEffortPicker } from './uaw-model-effort.jsx'
import {
  ArrowUpIcon,
  AtSignIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  EditIcon,
  GlobeIcon,
  LayersIcon,
  PaperclipIcon,
  PlusIcon,
  QuoteIcon,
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

export const UawComposer = forwardRef(function UawComposer(
  {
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
    attachments: controlledAttachments = null,
    onAttachmentsChange = null,
    externalDragActive = false,
    quotes = null,
    onRemoveQuote = null,
    onClearQuotes = null,
    onRestoreQuotes = null,
    onSend,
    onEnqueue = null,
    onPreempt = null,
    onSteer,
    onInterrupt,
    queuedMessages = null,
    onRemoveQueued = null,
    onUpdateQueued = null,
    onSendQueuedNow = null,
    onMoveQueued = null,
    onClearQueue = null,
    disabled = false,
    submitDisabled = false,
    allowReplyWhileWaiting = false,
    placeholder = '',
    inputRef = null,
  },
  ref,
) {
  const isControlledAttachments =
    Array.isArray(controlledAttachments) && typeof onAttachmentsChange === 'function'
  const [internalAttachments, setInternalAttachments] = useState([])
  const attachments = isControlledAttachments ? controlledAttachments : internalAttachments
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments
  const latestDraftRef = useRef(draftText || '')
  latestDraftRef.current = draftText || ''
  const latestSessionKeyRef = useRef(session?.sessionKey || '')
  latestSessionKeyRef.current = session?.sessionKey || ''
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const prewarmTimerRef = useRef(null)
  const submitSeqRef = useRef(0)
  const [references, setReferences] = useState([])
  const [expandedQuoteIds, setExpandedQuoteIds] = useState({})
  const [uploadingCount, setUploadingCount] = useState(0)
  const uploadingCountRef = useRef(0)
  uploadingCountRef.current = uploadingCount
  const uploading = uploadingCount > 0
  const [uploadError, setUploadError] = useState('')
  const [webConfigBusy, setWebConfigBusy] = useState(false)
  const [sending, setSending] = useState(false)
  const [sendingMode, setSendingMode] = useState('')
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const [editingQueueId, setEditingQueueId] = useState('')
  const [editingQueueText, setEditingQueueText] = useState('')
  const [queueBusyId, setQueueBusyId] = useState('')
  const [previewImage, setPreviewImage] = useState(null)

  const setAttachments = useCallback(
    (updater) => {
      if (isControlledAttachments) {
        onAttachmentsChange(updater)
      } else {
        setInternalAttachments(updater)
      }
    },
    [isControlledAttachments, onAttachmentsChange],
  )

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
  const editImeRef = useRef(null)
  if (!editImeRef.current) editImeRef.current = createImeCompositionTracker()
  const editIme = editImeRef.current

  const queue = useMemo(() => {
    if (Array.isArray(queuedMessages)) return queuedMessages
    if (Array.isArray(session?.queuedMessages)) return session.queuedMessages
    return []
  }, [queuedMessages, session?.queuedMessages])

  useEffect(() => {
    if (editingQueueId && !queue.some((it) => it.id === editingQueueId)) {
      setEditingQueueId('')
      setEditingQueueText('')
    }
  }, [editingQueueId, queue])

  const prevSessionKeyRef = useRef(session?.sessionKey || '')
  useEffect(() => {
    const prevKey = prevSessionKeyRef.current
    const nextKey = session?.sessionKey || ''
    prevSessionKeyRef.current = nextKey
    setEditingQueueId('')
    setEditingQueueText('')
    setExpandedQuoteIds({})
    setUploadError('')
    setPreviewImage(null)
    // In uncontrolled mode, isolate unsent attachments/references when switching between two sessions
    // (preserving them during lazy empty -> created sessionKey transitions).
    if (prevKey && nextKey && prevKey !== nextKey) {
      setReferences([])
      if (!isControlledAttachments) {
        setInternalAttachments([])
      }
    }
  }, [session?.sessionKey, isControlledAttachments])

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

  useEffect(() => {
    return () => {
      clearTimeout(prewarmTimerRef.current)
      prewarmTimerRef.current = null
    }
  }, [session?.sessionKey, session?.providerId, session?.targetId, providerMeta?.id])

  const schedulePrewarm = useCallback(() => {
    if (disabled || isRunning || isChatGptWeb) return
    const pid = session?.providerId || providerMeta?.id || ''
    const skey = session?.__optimisticCreate ? '' : session?.sessionKey || ''
    if (!pid && !skey) return
    clearTimeout(prewarmTimerRef.current)
    prewarmTimerRef.current = setTimeout(() => {
      prewarmTimerRef.current = null
      prewarmUawSession({
        providerId: pid,
        targetId: session?.targetId || 'local',
        sessionKey: skey,
        cwd: session?.cwd || '',
      })
    }, 200)
  }, [disabled, isRunning, isChatGptWeb, session?.providerId, session?.targetId, session?.sessionKey, session?.cwd, session?.__optimisticCreate, providerMeta?.id])

  const handleTextChange = (val) => {
    onDraftChange?.(val)
    if (String(val || '').trim()) {
      schedulePrewarm()
    }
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

  const handleUploadFiles = useCallback(
    async (fileInput) => {
      if (disabled) return
      const isDropBundle =
        fileInput &&
        typeof fileInput === 'object' &&
        !Array.isArray(fileInput) &&
        !(typeof FileList !== 'undefined' && fileInput instanceof FileList) &&
        ('files' in fileInput || 'skippedDirectoryCount' in fileInput)
      const rawFiles = isDropBundle ? fileInput.files || [] : fileInput || []
      const skippedDirectoryCount = isDropBundle ? Number(fileInput.skippedDirectoryCount || 0) : 0
      if (!rawFiles.length && skippedDirectoryCount === 0) return

      if (isChatGptWeb) {
        setUploadError(
          'ChatGPT 网页桥接暂不支持直接上传本地文件附件，请切换 DSH / Codex / Antigravity 或在 ChatGPT 网页中上传',
        )
        return
      }

      const { accepted, warnings } = validateFilesForUpload(rawFiles, {
        existingCount: attachmentsRef.current.length + uploadingCountRef.current,
        skippedDirectoryCount,
      })

      if (accepted.length === 0) {
        if (warnings.length > 0) setUploadError(warnings.join('；'))
        return
      }

      setUploadingCount((c) => c + accepted.length)
      setUploadError(warnings.length > 0 ? warnings.join('；') : '')
      const errors = [...warnings]
      let succeededCount = 0

      try {
        for (const file of accepted) {
          try {
            const res = await uawUploadFile(file)
            succeededCount += 1
            setAttachments((prev) => [...prev, res])
          } catch (err) {
            const label = file?.name || '附件'
            errors.push(`「${label}」上传失败：${err?.message || '请重试'}`)
          } finally {
            setUploadingCount((c) => Math.max(0, c - 1))
          }
        }
        if (errors.length > 0) {
          setUploadError(errors.join('；'))
        }
        if (succeededCount > 0) {
          requestAnimationFrame(() => textareaRef.current?.focus?.())
        }
      } catch (err) {
        setUploadError(err?.message || '上传附件失败')
      }
    },
    [disabled, isChatGptWeb, setAttachments],
  )

  useImperativeHandle(
    ref,
    () => ({
      addFiles: (fileInput) => handleUploadFiles(fileInput),
      focus: () => textareaRef.current?.focus?.(),
    }),
    [handleUploadFiles],
  )

  const { isDragActive: isComposerDragOver, dropZoneProps: composerDropProps } = useFileDropZone({
    enabled: !disabled && !isChatGptWeb,
    preventNavigation: true,
    stopPropagation: false,
    unsupportedReason: isChatGptWeb ? 'ChatGPT 网页桥接暂不支持直接上传本地文件附件' : '',
    onDropFiles: (dropRes) => {
      void handleUploadFiles(dropRes)
    },
  })

  const activeQuotes = useMemo(() => normalizeQuoteList(quotes), [quotes])

  const hasContent = Boolean(
    (draftText || '').trim() || attachments.length > 0 || references.length > 0 || activeQuotes.length > 0,
  )

  const submit = async (submitMode = 'send') => {
    const mode = submitMode === true ? 'steer' : submitMode === false ? 'send' : submitMode
    const text = (draftText || '').trim()
    const blockedByInFlight =
      (sending && sendingMode === 'preempt') ||
      (sending && sendingMode === 'send' && mode === 'send')
    if (
      (!text && attachments.length === 0 && references.length === 0 && activeQuotes.length === 0) ||
      blockedByInFlight ||
      uploading ||
      disabled ||
      submitDisabled ||
      (isChatGptWeb && webConfigBusy)
    )
      return

    clearTimeout(prewarmTimerRef.current)
    prewarmTimerRef.current = null

    const seq = ++submitSeqRef.current
    const instantClear = mode !== 'preempt'
    const snapshot = {
      rawDraft: draftText || '',
      attachments: [...attachments],
      references: [...references],
      quotes: [...activeQuotes],
      sessionKey: session?.sessionKey || '',
    }
    const payload = {
      text,
      attachments: snapshot.attachments,
      references: snapshot.references,
      ...(snapshot.quotes.length > 0 ? { quotes: snapshot.quotes } : {}),
    }

    setUploadError('')
    if (mode === 'preempt' || mode === 'send') {
      setSending(true)
      setSendingMode(mode)
    }

    if (instantClear) {
      onDraftChange?.('')
      onClearQuotes?.()
      setAttachments([])
      setReferences([])
      setExpandedQuoteIds({})
      setAtQuery(null)
      setSlashQuery(null)
    }

    try {
      if (mode === 'steer') await onSteer?.(payload)
      else if (mode === 'preempt') await onPreempt?.(payload)
      else if (mode === 'enqueue') await onEnqueue?.(payload)
      else await onSend?.(payload)

      if (!instantClear && mountedRef.current) {
        onDraftChange?.('')
        onClearQuotes?.()
        setAttachments([])
        setReferences([])
        setExpandedQuoteIds({})
        setAtQuery(null)
        setSlashQuery(null)
      }
    } catch (err) {
      if (mountedRef.current) {
        if (!err?.__errorDisplayed) {
          setUploadError(err?.message || '发送失败')
        }
        if (
          instantClear &&
          !err?.__handledRollback &&
          latestSessionKeyRef.current === snapshot.sessionKey &&
          !(latestDraftRef.current || '').trim() &&
          attachmentsRef.current.length === 0
        ) {
          if (snapshot.rawDraft) onDraftChange?.(snapshot.rawDraft)
          if (snapshot.attachments.length > 0) setAttachments(snapshot.attachments)
          if (snapshot.references.length > 0) setReferences(snapshot.references)
          if (snapshot.quotes.length > 0) onRestoreQuotes?.(snapshot.quotes)
          requestAnimationFrame(() => textareaRef.current?.focus?.())
        }
      }
    } finally {
      if (mountedRef.current && submitSeqRef.current === seq) {
        setSending(false)
        setSendingMode('')
      }
    }
  }

  const handleQueueEditStart = async (item) => {
    if (!item?.id) return
    setUploadError('')
    if (!hasContent && onRemoveQueued) {
      setQueueBusyId(item.id)
      try {
        await onRemoveQueued(item.id)
        onDraftChange?.(item.displayText ?? item.text ?? '')
        if (Array.isArray(item.attachments) && item.attachments.length > 0) {
          setAttachments(item.attachments)
        }
        if (Array.isArray(item.references) && item.references.length > 0) {
          setReferences(item.references)
        }
        if (Array.isArray(item.quotes) && item.quotes.length > 0) {
          onRestoreQuotes?.(item.quotes)
        }
        requestAnimationFrame(() => {
          const el = textareaRef.current
          if (!el) return
          el.focus()
          try {
            const len = el.value.length
            el.setSelectionRange(len, len)
          } catch {}
        })
      } catch (err) {
        setUploadError(err?.message || '回填排队消息失败')
      } finally {
        setQueueBusyId('')
      }
      return
    }
    if (onUpdateQueued) {
      setEditingQueueId(item.id)
      setEditingQueueText(item.displayText ?? item.text ?? '')
    }
  }

  const handleQueueEditSave = async (itemId) => {
    if (!itemId || !onUpdateQueued) return
    const nextText = editingQueueText.trim()
    const targetItem = queue.find((it) => it.id === itemId)
    if (
      !nextText &&
      !(targetItem?.attachments?.length) &&
      !(targetItem?.references?.length) &&
      !(targetItem?.quotes?.length)
    ) {
      setUploadError('消息内容不能为空')
      return
    }
    setQueueBusyId(itemId)
    setUploadError('')
    try {
      await onUpdateQueued(itemId, { text: nextText })
      setEditingQueueId('')
      setEditingQueueText('')
    } catch (err) {
      setUploadError(err?.message || '保存排队消息失败')
    } finally {
      setQueueBusyId('')
    }
  }

  const runQueueAction = async (busyKey, fn) => {
    if (typeof fn !== 'function') return
    setQueueBusyId(busyKey)
    setUploadError('')
    try {
      await fn()
    } catch (err) {
      setUploadError(err?.message || '队列操作失败')
    } finally {
      setQueueBusyId('')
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
      if (isRunning) {
        if ((e.metaKey || e.ctrlKey) && caps.steerWhileRunning && onSteer) {
          void submit('steer')
        } else if ((e.metaKey || e.ctrlKey) && !caps.steerWhileRunning && caps.interrupt && onPreempt) {
          void submit('preempt')
        } else if (onEnqueue) {
          void submit('enqueue')
        } else if (caps.steerWhileRunning && onSteer) {
          void submit('steer')
        } else if (caps.interrupt && onPreempt) {
          void submit('preempt')
        }
      } else {
        void submit('send')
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

  const showDragRing = (isComposerDragOver || externalDragActive) && !disabled && !isChatGptWeb

  return (
    <div
      className={
        'uaw-composer-card' +
        (variant === 'hero' ? ' is-hero' : '') +
        (compact ? ' is-compact' : '') +
        (showDragRing ? ' is-file-drag-over' : '')
      }
      {...composerDropProps}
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

      {/* Queued Messages Tray (docked inside top of Composer Card) */}
      {queue.length > 0 && (
        <div
          className={'uaw-queue-tray' + (!isRunning ? ' is-paused' : '')}
          data-uaw-queue-tray=""
          aria-label="待发消息队列"
        >
          <div className="uaw-queue-head">
            <div className="uaw-queue-head-left">
              <LayersIcon size={12} className="uaw-queue-ic" />
              <span className="uaw-queue-title">待发队列 · {queue.length} 条</span>
              {isRunning ? (
                <span className="uaw-queue-hint">当前完成后自动发送</span>
              ) : (
                <span className="uaw-queue-status is-paused">已暂停</span>
              )}
            </div>
            <div className="uaw-queue-head-actions">
              {!isRunning && onSendQueuedNow && (
                <button
                  type="button"
                  className="uaw-queue-head-btn is-primary"
                  data-uaw-queue-resume=""
                  disabled={Boolean(queueBusyId)}
                  onClick={() => void runQueueAction('resume', () => onSendQueuedNow(queue[0].id, { mode: 'send' }))}
                >
                  立即发送
                </button>
              )}
              {onClearQueue && (
                <button
                  type="button"
                  className="uaw-queue-head-btn"
                  data-uaw-queue-clear=""
                  disabled={Boolean(queueBusyId)}
                  onClick={() => void runQueueAction('clear', () => onClearQueue())}
                >
                  清空
                </button>
              )}
            </div>
          </div>
          <div className="uaw-queue-list" role="list">
            {queue.map((item, idx) => {
              const isEditing = editingQueueId === item.id
              const isBusy = queueBusyId === item.id
              const preview = item.displayText ?? item.text ?? ''
              const itemRefs = Array.isArray(item.references) ? item.references : []
              const itemAtts = Array.isArray(item.attachments) ? item.attachments : []
              const itemQuotes = Array.isArray(item.quotes) ? item.quotes : []
              return (
                <div
                  key={item.id}
                  role="listitem"
                  className={'uaw-queue-item' + (isEditing ? ' is-editing' : '')}
                  data-uaw-queue-item={item.id}
                >
                  <span className="uaw-queue-idx">{idx + 1}</span>
                  {isEditing ? (
                    <div className="uaw-queue-edit-box">
                      <textarea
                        className="uaw-queue-edit-input"
                        data-uaw-queue-edit-input=""
                        rows={2}
                        autoFocus
                        value={editingQueueText}
                        onChange={(e) => setEditingQueueText(e.target.value)}
                        onCompositionStart={editIme.onCompositionStart}
                        onCompositionUpdate={editIme.onCompositionUpdate}
                        onCompositionEnd={editIme.onCompositionEnd}
                        onBlur={editIme.reset}
                        onKeyDown={(e) => {
                          if (editIme.shouldIgnoreKeyDown(e)) return
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault()
                            void handleQueueEditSave(item.id)
                          } else if (e.key === 'Escape') {
                            e.preventDefault()
                            setEditingQueueId('')
                            setEditingQueueText('')
                          }
                        }}
                      />
                      <div className="uaw-queue-edit-actions">
                        <button
                          type="button"
                          className="uaw-queue-mini-btn is-primary"
                          data-uaw-queue-edit-save=""
                          disabled={isBusy}
                          onClick={() => void handleQueueEditSave(item.id)}
                        >
                          保存
                        </button>
                        <button
                          type="button"
                          className="uaw-queue-mini-btn"
                          onClick={() => {
                            setEditingQueueId('')
                            setEditingQueueText('')
                          }}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="uaw-queue-item-body">
                        {preview && (
                          <div className="uaw-queue-item-text" title={preview}>
                            {preview}
                          </div>
                        )}
                        {(itemQuotes.length > 0 || itemRefs.length > 0 || itemAtts.length > 0) && (
                          <div className="uaw-queue-item-meta">
                            {itemQuotes.map((q, qIdx) => (
                              <span key={q.id || qIdx} className="uaw-queue-meta-chip is-quote" title={q.text}>
                                <QuoteIcon size={10} />
                                <span>{String(q.text || '').replace(/\s+/g, ' ').slice(0, 36)}</span>
                              </span>
                            ))}
                            {itemRefs.map((ref) => (
                              <span key={ref.path || ref} className="uaw-queue-meta-chip">
                                @{ref.path || ref}
                              </span>
                            ))}
                            {itemAtts.map((att, attIdx) => {
                              const imgSrc = resolveRenderableImageSrc(att)
                              if (imgSrc) {
                                return (
                                  <button
                                    key={att.id || att.name || attIdx}
                                    type="button"
                                    className="uaw-queue-meta-chip is-att is-previewable"
                                    data-uaw-queue-image-preview={att.name || ''}
                                    aria-label={att.name ? `放大查看图片：${att.name}` : '放大查看图片'}
                                    title={att.name ? `点击放大查看：${att.name}` : '点击放大查看'}
                                    onClick={() => setPreviewImage({ src: imgSrc, name: att.name || 'image' })}
                                  >
                                    <img src={imgSrc} alt={att.name || 'image'} className="uaw-queue-meta-thumb" />
                                    <span className="uaw-queue-meta-name">{att.name || '附件'}</span>
                                  </button>
                                )
                              }
                              return (
                                <span key={att.id || att.name || attIdx} className="uaw-queue-meta-chip is-att">
                                  <PaperclipIcon size={10} />
                                  <span className="uaw-queue-meta-name">{att.name || '附件'}</span>
                                </span>
                              )
                            })}
                          </div>
                        )}
                      </div>
                      <div className="uaw-queue-item-actions">
                        {idx > 0 && onMoveQueued && (
                          <button
                            type="button"
                            className="uaw-queue-act-btn"
                            data-uaw-queue-top={item.id}
                            aria-label="移至队首"
                            title="移至队首优先发送"
                            disabled={isBusy}
                            onClick={() => void runQueueAction(item.id, () => onMoveQueued(item.id, 0))}
                          >
                            <ArrowUpIcon size={12} />
                          </button>
                        )}
                        {!isRunning && onSendQueuedNow && (
                          <button
                            type="button"
                            className="uaw-queue-act-pill"
                            data-uaw-queue-send={item.id}
                            title="立即发送此条消息"
                            disabled={isBusy}
                            onClick={() => void runQueueAction(item.id, () => onSendQueuedNow(item.id, { mode: 'send' }))}
                          >
                            发送
                          </button>
                        )}
                        {isRunning && caps.steerWhileRunning && onSendQueuedNow && (
                          <button
                            type="button"
                            className="uaw-queue-act-pill"
                            data-uaw-queue-steer={item.id}
                            title="中途引导当前执行 (Steer)"
                            disabled={isBusy}
                            onClick={() => void runQueueAction(item.id, () => onSendQueuedNow(item.id, { mode: 'steer' }))}
                          >
                            引导
                          </button>
                        )}
                        {isRunning && !caps.steerWhileRunning && caps.interrupt && onSendQueuedNow && (
                          <button
                            type="button"
                            className="uaw-queue-act-pill is-preempt"
                            data-uaw-queue-preempt={item.id}
                            title="打断当前回复并立即发送此条消息"
                            disabled={Boolean(queueBusyId)}
                            onClick={() => void runQueueAction(item.id, () => onSendQueuedNow(item.id, { mode: 'preempt' }))}
                          >
                            {isBusy ? '插队中…' : '插队'}
                          </button>
                        )}
                        {(onRemoveQueued || onUpdateQueued) && (
                          <button
                            type="button"
                            className="uaw-queue-act-btn"
                            data-uaw-queue-edit={item.id}
                            aria-label="编辑排队消息"
                            title={!hasContent && onRemoveQueued ? '回填到输入框编辑' : '编辑排队消息'}
                            disabled={isBusy}
                            onClick={() => void handleQueueEditStart(item)}
                          >
                            <EditIcon size={12} />
                          </button>
                        )}
                        {onRemoveQueued && (
                          <button
                            type="button"
                            className="uaw-queue-act-btn is-danger"
                            data-uaw-queue-remove={item.id}
                            aria-label="移除排队消息"
                            title="移除此条排队消息"
                            disabled={isBusy}
                            onClick={() => void runQueueAction(item.id, () => onRemoveQueued(item.id))}
                          >
                            <CloseIcon size={12} />
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Quoted excerpts attached via `Quote ⌘L` */}
      {activeQuotes.length > 0 && (
        <div className="uaw-composer-quotes" data-uaw-composer-quotes="" aria-label="已引用内容">
          {activeQuotes.map((q, idx) => {
            const qKey = q.id || `quote-${idx}`
            const isExpanded = Boolean(expandedQuoteIds[qKey])
            const isLong = q.text.length > 140 || q.text.split('\n').length > 2
            return (
              <div
                key={qKey}
                className={'uaw-composer-quote' + (isExpanded ? ' is-expanded' : '')}
                data-uaw-composer-quote={qKey}
              >
                <span className="uaw-composer-quote-ic" aria-hidden="true">
                  <QuoteIcon size={12} />
                </span>
                <button
                  type="button"
                  className="uaw-composer-quote-body"
                  title={isLong ? (isExpanded ? '点击收起' : '点击展开全文') : q.text}
                  onClick={() => {
                    if (!isLong) return
                    setExpandedQuoteIds((prev) => ({ ...prev, [qKey]: !prev[qKey] }))
                  }}
                >
                  <span className="uaw-composer-quote-text">{q.text}</span>
                </button>
                <button
                  type="button"
                  className="uaw-composer-quote-rm"
                  data-uaw-composer-quote-remove={qKey}
                  aria-label="移除此引用"
                  title="移除此引用"
                  onClick={() => onRemoveQuote?.(q.id || idx, idx)}
                >
                  <CloseIcon size={11} />
                </button>
              </div>
            )
          })}
        </div>
      )}

      {/* Attached files & `@` references */}
      {(references.length > 0 || attachments.length > 0 || uploadingCount > 0) && (
        <div className="uaw-composer-chips" data-uaw-composer-chips="">
          {references.map((ref) => (
            <span key={ref.path} className="uaw-chip">
              <span className="uaw-chip-name" title={ref.path}>@{ref.path}</span>
              <button
                type="button"
                aria-label={'移除 ' + ref.path}
                onClick={() => setReferences((prev) => prev.filter((r) => r.path !== ref.path))}
              >
                <CloseIcon size={11} />
              </button>
            </span>
          ))}
          {attachments.map((att, idx) => {
            const sizeLabel = typeof att.size === 'number' ? formatFileSize(att.size) : ''
            const chipTitle = sizeLabel ? `${att.name || '附件'} (${sizeLabel})` : att.name || '附件'
            const imgSrc = resolveRenderableImageSrc(att)
            return (
              <span
                key={att.id || `${att.name || 'att'}-${idx}`}
                className={'uaw-chip is-att' + (imgSrc ? ' is-image' : '')}
                data-uaw-attachment-chip={att.name || ''}
                title={imgSrc ? `${chipTitle}（点击放大查看）` : chipTitle}
              >
                {imgSrc ? (
                  <button
                    type="button"
                    className="uaw-chip-preview-btn"
                    data-uaw-attachment-preview={att.name || ''}
                    aria-label={att.name ? `放大查看图片：${att.name}` : '放大查看图片'}
                    onClick={() => setPreviewImage({ src: imgSrc, name: att.name || 'image' })}
                  >
                    <img src={imgSrc} alt={att.name || 'image'} className="uaw-chip-thumb" />
                    <span className="uaw-chip-name">{att.name}</span>
                  </button>
                ) : (
                  <>
                    <PaperclipIcon size={11} className="uaw-chip-ic" />
                    <span className="uaw-chip-name">{att.name}</span>
                  </>
                )}
                <button
                  type="button"
                  className="uaw-chip-remove-btn"
                  aria-label={'移除 ' + att.name}
                  onClick={() =>
                    setAttachments((prev) =>
                      prev.filter((a, i) => (att.id ? a.id !== att.id : i !== idx)),
                    )
                  }
                >
                  <CloseIcon size={11} />
                </button>
              </span>
            )
          })}
          {uploadingCount > 0 && (
            <span className="uaw-chip is-uploading" data-uaw-uploading-chip="" role="status">
              <span className="uaw-spin-xs" aria-hidden="true" />
              <span>{uploadingCount > 1 ? `正在上传 ${uploadingCount} 个附件…` : '正在上传附件…'}</span>
            </span>
          )}
        </div>
      )}

      {uploadError && (
        <div className="uaw-composer-err" role="alert" data-uaw-upload-error="">
          <span className="uaw-composer-err-text">{uploadError}</span>
          <button
            type="button"
            className="uaw-composer-err-close"
            aria-label="关闭错误提示"
            onClick={() => setUploadError('')}
          >
            <CloseIcon size={11} />
          </button>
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
              ? onEnqueue
                ? caps.interrupt && onPreempt
                  ? 'ChatGPT 正在回复中：回车加入队列，或点「插队」(⌘Enter) 打断并立即发送…'
                  : 'ChatGPT 正在回复中：输入内容回车加入队列，完成后自动发送…'
                : 'ChatGPT 网页正在回复中…'
              : '向 Chrome 中已登录的 ChatGPT 网页发消息…'
            : isRunning
              ? onEnqueue
                ? caps.steerWhileRunning
                  ? `任务运行中：输入消息回车加入队列，或点「引导」(⌘Enter) 中途插队…`
                  : caps.interrupt && onPreempt
                    ? `任务运行中：输入消息回车加入队列，或点「插队」(⌘Enter) 打断并立即发送…`
                    : `任务运行中：输入消息回车加入队列，当前完成后自动发送…`
                : caps.steerWhileRunning
                  ? `任务运行中：输入补充指令可中途引导 ${providerMeta?.shortName || ''}…`
                  : caps.interrupt && onPreempt
                    ? `任务运行中：输入消息点「插队」(⌘Enter) 打断并立即发送…`
                    : `任务运行中…`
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

          {/* Mid-turn Steer button (Codex / DSH when running & draft non-empty) */}
          {isRunning && caps.steerWhileRunning && hasContent && onSteer && (
            <button
              type="button"
              className="uaw-steer-btn"
              data-uaw-steer=""
              disabled={(sending && sendingMode === 'preempt') || uploading || disabled || submitDisabled}
              title="在不中断当前执行的情况下发送补充引导 (⌘Enter)"
              onClick={() => void submit('steer')}
            >
              引导
            </button>
          )}

          {/* Interrupt & Send Preempt button (Antigravity / ChatGPT Web when running & draft non-empty) */}
          {isRunning && !caps.steerWhileRunning && caps.interrupt && hasContent && onPreempt && (
            <button
              type="button"
              className="uaw-steer-btn is-preempt"
              data-uaw-preempt=""
              disabled={(sending && sendingMode === 'preempt') || uploading || disabled || submitDisabled || (isChatGptWeb && webConfigBusy)}
              title="打断当前回复并立即发送此消息 (⌘Enter)"
              onClick={() => void submit('preempt')}
            >
              {sending && sendingMode === 'preempt' ? '插队中…' : '插队'}
            </button>
          )}

          {/* Queue Send button while running */}
          {isRunning && onEnqueue && hasContent && (
            <button
              type="button"
              className={'uaw-queue-submit-btn' + (compact ? ' is-icon' : '')}
              data-uaw-enqueue=""
              aria-label="加入发送队列"
              title="加入消息队列，当前回复完成后自动发送 (Enter)"
              disabled={disabled || submitDisabled || (sending && sendingMode === 'preempt') || uploading || (isChatGptWeb && webConfigBusy)}
              onClick={() => void submit('enqueue')}
            >
              <ArrowUpIcon size={14} />
              {!compact && <span>排队</span>}
            </button>
          )}

          {/* Iconic 32px Circular Primary Action Button (↑ Send / ■ Stop) */}
          {isRunning && caps.interrupt ? (
            <button
              type="button"
              className="uaw-send-btn is-stop"
              data-uaw-stop=""
              aria-label="停止生成"
              title={submitDisabled ? '正在建立会话连接…' : '停止当前执行'}
              disabled={submitDisabled}
              onClick={onInterrupt}
            >
              <StopSquareIcon size={13} />
            </button>
          ) : (
            <button
              type="button"
              className="uaw-send-btn"
              data-uaw-send=""
              aria-label={isRunning && onEnqueue ? '加入发送队列' : '发送消息'}
              title={isRunning && onEnqueue ? '加入发送队列 (Enter)' : '发送 (Enter)'}
              disabled={
                disabled ||
                submitDisabled ||
                (sending && (sendingMode === 'send' || sendingMode === 'preempt')) ||
                uploading ||
                (isRunning && !onEnqueue) ||
                (isChatGptWeb && webConfigBusy) ||
                !hasContent
              }
              onClick={() => void submit(isRunning && onEnqueue ? 'enqueue' : 'send')}
            >
              {sending && sendingMode === 'send' ? <span className="uaw-spin-xs" aria-hidden="true" /> : <ArrowUpIcon size={16} />}
            </button>
          )}
        </div>
      </div>

      <UawImageLightbox image={previewImage} onClose={() => setPreviewImage(null)} />
    </div>
  )
})
