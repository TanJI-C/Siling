import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'

const noop = () => {}

const PromptInspectorContext = createContext({
  active: false,
  focusId: '',
  focusLabel: '',
  note: '',
  startInspect: noop,
  stopInspect: noop,
  openPrompt: noop,
  locateSlot: noop,
  registerHandlers: () => noop,
})

export function PromptInspectorProvider({ children }) {
  const [state, setState] = useState({ active: false, focusId: '', focusLabel: '', note: '' })
  const handlersRef = useRef({ onOpenPrompt: noop, onLocateSlot: noop })

  const registerHandlers = useCallback((handlers) => {
    handlersRef.current = { ...handlersRef.current, ...handlers }
    return () => {
      handlersRef.current = { onOpenPrompt: noop, onLocateSlot: noop }
    }
  }, [])

  const startInspect = useCallback((focusId = '', focusLabel = '', note = '') => {
    setState({ active: true, focusId, focusLabel, note })
  }, [])

  const stopInspect = useCallback(() => {
    setState({ active: false, focusId: '', focusLabel: '', note: '' })
  }, [])

  const openPrompt = useCallback((promptId = '') => {
    setState({ active: false, focusId: '', focusLabel: '', note: '' })
    handlersRef.current.onOpenPrompt?.(promptId)
  }, [])

  const locateSlot = useCallback((slot) => {
    if (!slot) return
    const msg = handlersRef.current.onLocateSlot?.(slot) || ''
    setState({
      active: true,
      focusId: slot.id,
      focusLabel: slot.name || slot.id,
      note: typeof msg === 'string' ? msg : '',
    })
  }, [])

  useEffect(() => {
    if (!state.active) return
    const onKeyDown = (e) => {
      if (e.key === 'Escape') stopInspect()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [state.active, stopInspect])

  const value = useMemo(
    () => ({
      ...state,
      startInspect,
      stopInspect,
      openPrompt,
      locateSlot,
      registerHandlers,
    }),
    [state, startInspect, stopInspect, openPrompt, locateSlot, registerHandlers],
  )

  return <PromptInspectorContext.Provider value={value}>{children}</PromptInspectorContext.Provider>
}

export function usePromptInspector() {
  return useContext(PromptInspectorContext)
}

export function PromptPin({ id, label, title }) {
  const { active, focusId, openPrompt } = usePromptInspector()
  const ref = useRef(null)
  const focused = active && focusId === id

  useEffect(() => {
    if (!focused || !ref.current) return
    const timer = setTimeout(() => {
      ref.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center', inline: 'nearest' })
    }, 120)
    return () => clearTimeout(timer)
  }, [focused])

  if (!active) return null
  return (
    <button
      ref={ref}
      type="button"
      className="pm-live-pin"
      data-prompt-pin={id}
      data-focused={focused ? 'true' : undefined}
      title={title || `点击跳转到「Prompt 管理」编辑 ${label}（${id}）`}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        openPrompt(id)
      }}
    >
      <span aria-hidden="true">⚡</span>
      <span>{label}</span>
    </button>
  )
}

export function PromptInspectBanner() {
  const { active, focusId, focusLabel, note, openPrompt, stopInspect } = usePromptInspector()
  if (!active) return null
  return (
    <div className="pm-inspect-banner" role="region" aria-label="Prompt 透视模式">
      <div className="pm-inspect-banner-text">
        <strong>⚡ Prompt 透视已开启</strong>
        <span>
          {focusLabel
            ? `已定位到「${focusLabel}」（闪烁蓝标处）；点击任意 ⚡ 标牌即可直达编辑对应 Prompt。`
            : '页面中已标出所有会注入 Prompt 的真实控件，点击任意 ⚡ 标牌即可直达编辑。'}
        </span>
        {note && <em className="pm-inspect-note">{note}</em>}
      </div>
      <div className="pm-inspect-banner-actions">
        <button type="button" onClick={() => openPrompt(focusId)}>
          返回 Prompt 管理
        </button>
        <button type="button" onClick={stopInspect}>
          退出透视 (Esc)
        </button>
      </div>
    </div>
  )
}
