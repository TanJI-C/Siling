/**
 * Codex-style Unified Model + Reasoning Effort Slider (`ModelEffortPicker`).
 *
 * Combines native model selection and stepped reasoning-effort control into a
 * single ghost trigger pill (`ModelName · xhigh ▾`) and one frosted-glass DSH
 * popover:
 * - Top section: scrollable native model list with descriptions & active check.
 *   Selecting a model keeps the popover open when effort levels are available
 *   so the user can immediately tune reasoning depth in the same interaction.
 * - Bottom section: tactile stepped slider rail (`<input type="range">` +
 *   synced filled progress bar + discrete ticks + clickable stop buttons with
 *   `data-effort-value`) supporting 2 to 6+ native effort levels dynamically.
 */

import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { uawRpc } from './uaw-api.mjs'
import { CheckIcon, ChevronDownIcon, SparkleIcon } from './uaw-icons.jsx'

const EFFORT_META = {
  none: {
    short: 'None',
    pill: 'none',
    desc: '即时响应 · 关闭额外思考',
    tone: 'subtle',
  },
  off: {
    short: 'Off',
    pill: 'off',
    desc: '即时响应 · 关闭额外思考',
    tone: 'subtle',
  },
  instant: {
    short: 'Instant',
    pill: 'instant',
    desc: '即时响应 · 极低延迟',
    tone: 'subtle',
  },
  minimal: {
    short: 'Min',
    pill: 'min',
    desc: '极速响应 · 最低思考开销',
    tone: 'low',
  },
  low: {
    short: 'Low',
    pill: 'low',
    desc: '快速响应 · 低思考开销，适合日常轻改动',
    tone: 'low',
  },
  medium: {
    short: 'Medium',
    pill: 'medium',
    desc: '均衡推理 · 兼顾代码质量与响应速度',
    tone: 'medium',
  },
  high: {
    short: 'High',
    pill: 'high',
    desc: '深度推理 · 适合复杂调试与多文件重构',
    tone: 'high',
  },
  xhigh: {
    short: 'XHigh',
    pill: 'xhigh',
    desc: '极限深度推理 · 面向高难架构与疑难问题',
    tone: 'xhigh',
  },
  extra: {
    short: 'Extra',
    pill: 'xhigh',
    desc: '极限深度推理 · 面向高难架构与疑难问题',
    tone: 'xhigh',
  },
  extra_high: {
    short: 'XHigh',
    pill: 'xhigh',
    desc: '极限深度推理 · 面向高难架构与疑难问题',
    tone: 'xhigh',
  },
  max: {
    short: 'Max',
    pill: 'max',
    desc: '最高算力推理 · 最大化规划与验证深度',
    tone: 'xhigh',
  },
  ultra: {
    short: 'Ultra',
    pill: 'ultra',
    desc: '最高算力推理 · 最大化规划与验证深度',
    tone: 'xhigh',
  },
}

function normalizeEffort(opt) {
  if (!opt) return null
  const id = String(opt.id ?? opt.value ?? opt.reasoningEffort ?? '').trim()
  if (!id) return null
  return {
    id,
    label: String(opt.label || opt.name || id).trim(),
    description: String(opt.description || '').trim(),
  }
}

function effortMetaFor(opt) {
  const key = String(opt?.id || '').toLowerCase().replace(/[\s-]+/g, '_')
  const known = EFFORT_META[key]
  if (known) {
    return {
      short: known.short,
      pill: known.pill,
      desc: known.desc,
      tone: known.tone,
      rawDesc: opt?.description || known.desc,
    }
  }
  const rawLabel = opt?.label || opt?.id || ''
  return {
    short: rawLabel.length > 8 ? rawLabel.slice(0, 8) : rawLabel,
    pill: opt?.id || rawLabel,
    desc: opt?.description || `推理强度：${rawLabel}`,
    tone: 'medium',
    rawDesc: opt?.description || rawLabel,
  }
}

function compactModelDisplay(modelObj, fallbackId = '') {
  const raw = modelObj?.name || modelObj?.label || fallbackId || '选择模型'
  return String(raw).trim()
}

export function WebModelEffortPicker({ sessionKey = '', initialConfig, onApplied, onBusyChange, disabled, placement = 'top' }) {
  const [config, setConfig] = useState(initialConfig)
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const wrap = useRef(null)
  useEffect(() => {
    if (!open) return
    const close = event => {
      if (event.key === 'Escape' || (event.type === 'pointerdown' && !wrap.current?.contains(event.target))) setOpen(false)
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', close)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', close)
    }
  }, [open])
  const request = async patch => {
    setPending(true)
    onBusyChange?.(true)
    setError('')
    try {
      const updated = patch
        ? await uawRpc('config.update', { providerId: 'chatgpt-web', sessionKey, patch })
        : await uawRpc('chatgpt.config', { sessionKey })
      setConfig(updated)
      if (patch) onApplied?.(updated)
    } catch (err) { setError(err.message) }
    finally { setPending(false); onBusyChange?.(false) }
  }
  const current = config?.current || {}
  const effortName = config?.efforts?.find(e => e.id === current.effort)?.label
  return <div className="uaw-select-wrap uaw-me-wrap" ref={wrap}>
    <button type="button" className="uaw-ghost-select uaw-me-trigger" aria-label="模型与推理深度"
      aria-haspopup="dialog" aria-expanded={open} disabled={disabled} data-uaw-select="model-effort"
      onClick={() => { if (!open && !pending) void request(); setOpen(!open) }}>
      <span className="uaw-me-model-name">{current.model || '模型与推理深度'}</span>
      {effortName && <span className="uaw-me-effort-pill">{effortName}</span>}
      <ChevronDownIcon size={12} />
    </button>
    {open && <div role="dialog" aria-label="选择网页模型与推理深度" aria-busy={pending}
      className={'uaw-menu-pop uaw-select-pop uaw-model-effort-pop uaw-web-model-pop is-end is-' + placement}>
      {pending && <div role="status">正在与 ChatGPT 网页同步…</div>}
      {error && <div role="alert">{error} <button type="button" onClick={() => void request()}>重新读取</button></div>}
      {['model', 'effort'].map(field => {
        const options = config?.[field === 'model' ? 'models' : 'efforts']
        if (!options?.length) return null
        return <label key={field}>{field === 'model' ? '模型' : '推理深度'}
          <select value={current[field] || ''} disabled={pending || disabled}
            onChange={ev => void request({ [field]: ev.target.value })}>
            {!current[field] && <option value="">选择</option>}
            {options.map(o => <option value={o.id} key={o.id} disabled={o.disabled}>{o.label}</option>)}
          </select>
        </label>
      })}
    </div>}
  </div>
}

export function ModelEffortPicker({
  models = [],
  model = '',
  efforts = [],
  effort = '',
  disabled = false,
  placement = 'top',
  align = 'end',
  onModelChange,
  onEffortChange,
}) {
  const [open, setOpen] = useState(false)
  const [resolvedPlacement, setResolvedPlacement] = useState(placement)
  const [popMaxHeight, setPopMaxHeight] = useState(null)
  const wrapRef = useRef(null)
  const triggerRef = useRef(null)
  const popId = useId()

  const activeModel = useMemo(
    () => models.find((m) => m.id === model) || models[0] || null,
    [models, model],
  )

  const effectiveEfforts = useMemo(() => {
    const raw =
      Array.isArray(activeModel?.supportedEfforts) && activeModel.supportedEfforts.length > 0
        ? activeModel.supportedEfforts
        : Array.isArray(efforts)
          ? efforts
          : []
    const seen = new Set()
    const out = []
    for (const item of raw) {
      const norm = normalizeEffort(item)
      if (!norm || seen.has(norm.id)) continue
      seen.add(norm.id)
      out.push(norm)
    }
    return out
  }, [activeModel, efforts])

  const activeEffortIdx = useMemo(() => {
    if (!effectiveEfforts.length) return -1
    const exact = effectiveEfforts.findIndex((e) => e.id === effort)
    if (exact >= 0) return exact
    if (activeModel?.defaultEffort) {
      const defIdx = effectiveEfforts.findIndex((e) => e.id === activeModel.defaultEffort)
      if (defIdx >= 0) return defIdx
    }
    return 0
  }, [effectiveEfforts, effort, activeModel?.defaultEffort])

  const activeEffort = activeEffortIdx >= 0 ? effectiveEfforts[activeEffortIdx] : null
  const activeEffortMeta = activeEffort ? effortMetaFor(activeEffort) : null
  const hasModels = models.length > 0 && Boolean(onModelChange)
  const hasEfforts = effectiveEfforts.length > 0 && Boolean(onEffortChange)

  // Smart viewport flip & dynamic max-height when opening so the popover never clips off-screen
  const computeLayout = () => {
    const el = wrapRef.current
    if (!el || typeof window === 'undefined') return { dir: placement, maxH: null }
    const rect = el.getBoundingClientRect()
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - 16)
    const spaceAbove = Math.max(0, rect.top - 52) // leave clearance below 44px topbar
    const needed = hasModels && hasEfforts ? 416 : 250
    let dir = placement
    if (placement === 'bottom' && spaceBelow < needed && spaceAbove > spaceBelow) {
      dir = 'top'
    } else if (placement === 'top' && spaceAbove < needed && spaceBelow > spaceAbove) {
      dir = 'bottom'
    }
    const avail = dir === 'top' ? spaceAbove : spaceBelow
    return { dir, maxH: Math.max(220, Math.floor(Math.min(440, avail))) }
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

  if (!hasModels && !hasEfforts) return null

  const modelLabel = hasModels ? compactModelDisplay(activeModel, model) : '推理深度'
  const showEffortInTrigger = hasEfforts && Boolean(activeEffort)
  const fillPct =
    effectiveEfforts.length > 1
      ? (Math.max(0, activeEffortIdx) / (effectiveEfforts.length - 1)) * 100
      : 100

  const triggerTitle = showEffortInTrigger
    ? `${modelLabel} · 推理深度: ${activeEffortMeta.short} (${activeEffortMeta.desc})`
    : modelLabel

  const handleModelPick = (m) => {
    onModelChange?.(m.id)
    const nextEfforts =
      Array.isArray(m.supportedEfforts) && m.supportedEfforts.length > 0
        ? m.supportedEfforts
        : effectiveEfforts
    // Keep popover open when reasoning efforts are available so the user can immediately slide effort too
    if (!onEffortChange || nextEfforts.length === 0) {
      setOpen(false)
    }
  }

  return (
    <div className="uaw-select-wrap uaw-me-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={'uaw-ghost-select uaw-me-trigger' + (open ? ' is-open' : '')}
        aria-label="模型与推理深度"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        data-uaw-select="model-effort"
        disabled={disabled}
        title={triggerTitle}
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
        <span className="uaw-me-model-name">{modelLabel}</span>
        {showEffortInTrigger && (
          <>
            <span className="uaw-me-dot" aria-hidden="true">·</span>
            <span className={'uaw-me-effort-pill is-tone-' + activeEffortMeta.tone}>
              {activeEffortMeta.pill}
            </span>
          </>
        )}
        <ChevronDownIcon size={12} className={'uaw-ghost-select-chev' + (open ? ' is-open' : '')} />
      </button>

      {open && (
        <div
          id={popId}
          role="dialog"
          aria-label="选择模型与推理深度"
          data-uaw-popover="model-effort"
          style={popMaxHeight ? { '--uaw-me-max-h': `${popMaxHeight}px` } : undefined}
          className={
            'uaw-menu-pop uaw-select-pop uaw-model-effort-pop' +
            (resolvedPlacement === 'top' ? ' is-top' : ' is-bottom') +
            (align === 'end' ? ' is-end' : ' is-start')
          }
        >
          {/* Top Section: Native Model Catalog */}
          {hasModels && (
            <div className="uaw-me-section">
              <div className="uaw-me-section-head">
                <span className="uaw-me-section-title">模型</span>
                <span className="uaw-me-section-count">{models.length}</span>
              </div>
              <div className="uaw-me-model-list" role="listbox" aria-label="可用模型">
                {models.map((m) => {
                  const selected = m.id === (activeModel?.id || model)
                  return (
                    <button
                      key={m.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-option-value={m.id}
                      className={'uaw-menu-item uaw-me-model-opt' + (selected ? ' is-selected' : '')}
                      onClick={() => handleModelPick(m)}
                    >
                      <div className="uaw-menu-item-copy">
                        <strong>{m.name || m.id}</strong>
                        {m.description && <small className="uaw-me-model-desc">{m.description}</small>}
                      </div>
                      {selected && <CheckIcon size={14} className="uaw-menu-check" />}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {hasModels && hasEfforts && <div className="uaw-menu-sep uaw-me-sep" />}

          {/* Bottom Section: Codex-inspired Stepped Reasoning Effort Slider */}
          {hasEfforts && (
            <div className="uaw-me-effort-section">
              <div className="uaw-me-effort-head">
                <span className="uaw-me-effort-label">
                  <SparkleIcon size={13} className="uaw-me-effort-ic" />
                  <span>推理深度</span>
                </span>
                {activeEffortMeta && (
                  <span className={'uaw-me-effort-badge is-tone-' + activeEffortMeta.tone}>
                    {activeEffortMeta.short}
                  </span>
                )}
              </div>

              <div className="uaw-effort-rail-wrap">
                <div className="uaw-effort-track" aria-hidden="true">
                  <div
                    className={'uaw-effort-fill is-tone-' + (activeEffortMeta?.tone || 'medium')}
                    style={{ width: `${fillPct}%` }}
                  />
                  {effectiveEfforts.map((opt, idx) => {
                    const leftPct =
                      effectiveEfforts.length > 1 ? (idx / (effectiveEfforts.length - 1)) * 100 : 50
                    return (
                      <span
                        key={opt.id}
                        className={
                          'uaw-effort-tick' +
                          (idx <= activeEffortIdx ? ' is-passed' : '') +
                          (idx === activeEffortIdx ? ' is-current' : '')
                        }
                        style={{ left: `${leftPct}%` }}
                      />
                    )
                  })}
                </div>
                <input
                  type="range"
                  className="uaw-effort-range"
                  data-uaw-effort-slider
                  min={0}
                  max={Math.max(0, effectiveEfforts.length - 1)}
                  step={1}
                  value={Math.max(0, activeEffortIdx)}
                  disabled={disabled || effectiveEfforts.length <= 1}
                  aria-label="推理深度"
                  aria-valuetext={activeEffortMeta ? `${activeEffortMeta.short} - ${activeEffortMeta.desc}` : ''}
                  onChange={(e) => {
                    const idx = Number(e.target.value)
                    const next = effectiveEfforts[idx]
                    if (next) onEffortChange?.(next.id)
                  }}
                />
              </div>

              <div
                className={'uaw-effort-stops' + (effectiveEfforts.length >= 6 ? ' is-dense' : '')}
                style={{ '--uaw-effort-count': effectiveEfforts.length }}
                role="radiogroup"
                aria-label="推理深度档位"
              >
                {effectiveEfforts.map((opt, idx) => {
                  const isActive = idx === activeEffortIdx
                  const meta = effortMetaFor(opt)
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={isActive}
                      data-effort-value={opt.id}
                      title={meta.rawDesc}
                      className={'uaw-effort-stop' + (isActive ? ' is-active' : '')}
                      disabled={disabled}
                      onClick={() => onEffortChange?.(opt.id)}
                    >
                      {meta.short}
                    </button>
                  )
                })}
              </div>

              {activeEffortMeta && (
                <div className="uaw-effort-desc" title={activeEffortMeta.rawDesc}>
                  {activeEffortMeta.desc}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
