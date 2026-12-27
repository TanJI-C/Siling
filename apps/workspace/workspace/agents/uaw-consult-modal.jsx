/**
 * Cross-Agent Prompt Optimizer & Consultation Modal (`UawConsultModal`).
 *
 * Lets a user in ANY active session (e.g. Codex CLI) consult ANOTHER provider
 * (e.g. Antigravity, or Codex independent consult) — optionally enriched with
 * synced ChatGPT Web discussions — to optimize a prompt, get a second opinion,
 * or review a plan/code before applying or sending it in the current session.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { isImeComposingEvent } from '../shared/ime-guard.mjs'
import { uawRpc } from './uaw-api.mjs'
import { ModelEffortPicker, WebModelEffortPicker } from './uaw-model-effort.jsx'
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  CopyIcon,
  GlobeIcon,
  RefreshIcon,
  RuntimeMark,
  SparklesIcon,
} from './uaw-icons.jsx'

const CONSULT_PURPOSES = [
  {
    id: 'optimize_prompt',
    label: '优化 Prompt',
    desc: '结构化改写草稿，输出清晰可执行的指令',
    resultHeading: '优化后 Prompt',
  },
  {
    id: 'second_opinion',
    label: '架构/方案第二意见',
    desc: '独立评估技术选型、潜在风险与替代方案',
    resultHeading: '第二意见与建议',
  },
  {
    id: 'code_review',
    label: '代码/计划审查',
    desc: '检查实现计划、边界条件与回归盲区',
    resultHeading: '审查意见与改进建议',
  },
]

function isConsultableProvider(p) {
  if (!p || !p.id) return false
  if (p.id === 'chatgpt-web' || p.capabilities?.bidirectionalWebBridge) return true
  if (p.capabilities?.readOnly || p.capabilities?.webCompanion) return false
  return true
}

function isProviderReady(p) {
  if (!p) return false
  if (p.id === 'chatgpt-web') return Boolean(p.status?.bridgeConnected)
  return p.status?.state === 'ready'
}

function pickDefaultConsultant(consultable, currentProviderId) {
  const readyOther = consultable.find((p) => p.id !== currentProviderId && isProviderReady(p))
  if (readyOther) return readyOther.id
  const anyOther = consultable.find((p) => p.id !== currentProviderId)
  if (anyOther) return anyOther.id
  const anyReady = consultable.find((p) => isProviderReady(p))
  return anyReady?.id || consultable[0]?.id || ''
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

export function UawConsultModal({
  open,
  draftText = '',
  currentProviderId = '',
  currentSessionKey = '',
  cwd = '',
  providers = [],
  chatgptSessions = [],
  onApplyPrompt,
  onSendPrompt,
  onClose,
}) {
  const runnableProviders = useMemo(() => {
    const filtered = (Array.isArray(providers) ? providers : []).filter(isConsultableProvider)
    return filtered.length ? filtered : Array.isArray(providers) ? providers : []
  }, [providers])

  const [targetProviderId, setTargetProviderId] = useState('')
  const [purpose, setPurpose] = useState('optimize_prompt')
  const [promptInput, setPromptInput] = useState('')
  const [selectedRefKeys, setSelectedRefKeys] = useState([])
  const [refFilter, setRefFilter] = useState('')

  // Per-provider native config cache for optional Model + Effort selection
  const configCacheRef = useRef(new Map())
  const [targetConfig, setTargetConfig] = useState(null)
  const [targetModel, setTargetModel] = useState('')
  const [targetEffort, setTargetEffort] = useState('')

  // Execution & Result state
  const [webConfigBusy, setWebConfigBusy] = useState(false)
  const [running, setRunning] = useState(false)
  const [elapsedMs, setElapsedMs] = useState(0)
  const [error, setError] = useState('')
  const [result, setResult] = useState(null)
  const [resultText, setResultText] = useState('')
  const [copied, setCopied] = useState(false)

  const wasOpenRef = useRef(false)
  const inputRef = useRef(null)

  // Initialize modal state cleanly when opening
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setTargetProviderId(pickDefaultConsultant(runnableProviders, currentProviderId))
      setPurpose('optimize_prompt')
      setPromptInput(String(draftText || ''))
      setSelectedRefKeys([])
      setRefFilter('')
      setError('')
      setResult(null)
      setResultText('')
      setCopied(false)
      setElapsedMs(0)
      setTimeout(() => inputRef.current?.focus(), 30)
    }
    wasOpenRef.current = Boolean(open)
  }, [open, draftText, currentProviderId, runnableProviders])

  // Load consultant provider config (models + efforts) when targetProviderId changes
  useEffect(() => {
    if (!open || !targetProviderId) return
    if (targetProviderId === 'chatgpt-web') {
      setTargetConfig(null)
      setTargetModel('')
      setTargetEffort('')
      return
    }
    let alive = true
    const cached = configCacheRef.current.get(targetProviderId)
    if (cached) {
      setTargetConfig(cached)
      setTargetModel(cached?.current?.model || cached?.models?.[0]?.id || '')
      setTargetEffort(cached?.current?.effort || '')
      return
    }
    setTargetConfig(null)
    setTargetModel('')
    setTargetEffort('')
    uawRpc('config.get', { providerId: targetProviderId, targetId: 'local' })
      .then((cfg) => {
        if (!alive || !cfg) return
        configCacheRef.current.set(targetProviderId, cfg)
        setTargetConfig(cfg)
        setTargetModel(cfg?.current?.model || cfg?.models?.[0]?.id || '')
        setTargetEffort(cfg?.current?.effort || '')
      })
      .catch(() => {
        if (alive) setTargetConfig(null)
      })
    return () => {
      alive = false
    }
  }, [open, targetProviderId])

  // Live elapsed timer while consulting
  useEffect(() => {
    if (!running) return
    const started = Date.now()
    setElapsedMs(0)
    const timer = setInterval(() => {
      setElapsedMs(Date.now() - started)
    }, 200)
    return () => clearInterval(timer)
  }, [running])

  // Escape closes modal unless an inner popover is open or already handled it
  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !running && !document.querySelector('[data-uaw-popover]')) {
        onClose?.()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, running, onClose])

  const filteredChatGpt = useMemo(() => {
    const list = Array.isArray(chatgptSessions) ? chatgptSessions : []
    const q = refFilter.trim().toLowerCase()
    if (!q) return list
    return list.filter(
      (s) =>
        String(s.title || '').toLowerCase().includes(q) ||
        String(s.preview || '').toLowerCase().includes(q) ||
        String(s.model || '').toLowerCase().includes(q),
    )
  }, [chatgptSessions, refFilter])

  if (!open) return null

  const currentProvider = providers.find((p) => p.id === currentProviderId)
  const targetProvider = runnableProviders.find((p) => p.id === targetProviderId) || runnableProviders[0] || null
  const isTargetWebBridge =
    targetProviderId === 'chatgpt-web' || Boolean(targetProvider?.capabilities?.bidirectionalWebBridge)
  const webBridgeConnected = Boolean(targetProvider?.status?.bridgeConnected)
  const webOpenTabCount = Number(targetProvider?.status?.openTabCount || 0)
  const activePurposeObj = CONSULT_PURPOSES.find((m) => m.id === purpose) || CONSULT_PURPOSES[0]

  const toggleRefKey = (sessionKey) => {
    setSelectedRefKeys((prev) =>
      prev.includes(sessionKey) ? prev.filter((k) => k !== sessionKey) : [...prev, sessionKey],
    )
  }

  const runConsult = async () => {
    const trimmed =
      promptInput.trim() ||
      (selectedRefKeys.length > 0
        ? '请基于附带的 ChatGPT 网页参考讨论上下文，提炼一份结构化、可直接执行的开发任务 Prompt。'
        : '')
    if (!trimmed || !targetProviderId || running || webConfigBusy) return
    setRunning(true)
    setError('')
    setCopied(false)
    try {
      const res = await uawRpc('agents.consult', {
        targetProviderId,
        prompt: trimmed,
        purpose,
        model: targetModel || undefined,
        effort: targetEffort || undefined,
        cwd: cwd || undefined,
        sourceProviderId: currentProviderId || undefined,
        sourceSessionKey: currentSessionKey || undefined,
        referenceSessionKeys: selectedRefKeys,
      })
      const rec = res?.record || res || {}
      const text = String(rec.optimizedPrompt || rec.optimized_prompt || rec.response || rec.text || '').trim()
      if (rec.error && !text) {
        setError(String(rec.error))
        return
      }
      setResult({
        targetProviderId: rec.targetProviderId || targetProviderId,
        targetModel: rec.targetModel || rec.model || targetModel || '',
        targetEffort: rec.targetEffort || rec.effort || targetEffort || '',
        rationale: String(rec.rationale || '').trim(),
        response: String(rec.response || text).trim(),
        durationMs: typeof rec.durationMs === 'number' ? rec.durationMs : null,
        purpose: rec.purpose || purpose,
        warning: rec.error || '',
      })
      setResultText(text)
    } catch (err) {
      setError(err?.message || String(err))
    } finally {
      setRunning(false)
    }
  }

  const handleCopyResult = async () => {
    if (!resultText) return
    try {
      await navigator.clipboard?.writeText(resultText)
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {
      // ignore clipboard restrictions
    }
  }

  const handleApply = () => {
    const text = resultText.trim()
    if (!text) return
    onApplyPrompt?.(text)
    onClose?.()
  }

  const handleSend = () => {
    const text = resultText.trim()
    if (!text) return
    onSendPrompt?.(text)
    onClose?.()
  }

  const showSplit = Boolean(running || result)
  const resultProvider = providers.find((p) => p.id === (result?.targetProviderId || targetProviderId))

  return (
    <div
      className="uaw-modal-backdrop"
      onClick={() => {
        if (!running) onClose?.()
      }}
    >
      <div
        className={'uaw-modal uaw-consult-modal' + (showSplit ? ' is-split' : '')}
        role="dialog"
        aria-modal="true"
        aria-label="跨 Agent 优化 Prompt 与咨询"
        data-uaw-consult-modal
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <header className="uaw-modal-head uaw-consult-head">
          <div className="uaw-consult-head-copy">
            <div className="uaw-consult-title-row">
              <span className="uaw-consult-head-ic" aria-hidden="true">
                <SparklesIcon size={16} />
              </span>
              <h3>跨 Agent 优化 Prompt / 咨询</h3>
              {currentProvider && targetProvider && (
                <span className="uaw-consult-pair-badge">
                  <RuntimeMark providerId={currentProvider.id} size={12} />
                  <span>{currentProvider.shortName || currentProvider.name}</span>
                  <ChevronRightIcon size={11} className="uaw-consult-pair-arrow" />
                  <RuntimeMark providerId={targetProvider.id} size={12} />
                  <span>{targetProvider.shortName || targetProvider.name}</span>
                </span>
              )}
            </div>
            <p className="uaw-muted">
              调用另一原生 Agent（可选附带已同步的 ChatGPT 网页讨论）润色 Prompt、获取架构第二意见或审查计划，不干扰当前会话上下文。
            </p>
          </div>
          <button
            type="button"
            className="uaw-ghost-icon"
            aria-label="关闭"
            disabled={running}
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </header>

        <div className="uaw-modal-body uaw-consult-body">
          {/* Row 1: Consultant Provider Selector + Optional Model & Effort Slider */}
          <div className="uaw-consult-config-row">
            <div className="uaw-consult-providers" role="radiogroup" aria-label="选择咨询 Agent">
              <span className="uaw-consult-label">咨询对象</span>
              <div className="uaw-consult-provider-pills">
                {runnableProviders.map((p) => {
                  const selected = p.id === targetProviderId
                  const isWeb = p.id === 'chatgpt-web' || Boolean(p.capabilities?.bidirectionalWebBridge)
                  const st = isWeb
                    ? p.status?.bridgeConnected
                      ? 'ready'
                      : 'auth_required'
                    : p.status?.state || 'unavailable'
                  const isCross = currentProviderId && p.id !== currentProviderId
                  const disabledBtn = running || (!isWeb && st === 'unavailable')
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-uaw-consult-provider={p.id}
                      disabled={disabledBtn}
                      className={'uaw-consult-provider-btn' + (selected ? ' is-active' : '')}
                      title={
                        isWeb
                          ? p.status?.bridgeConnected
                            ? 'ChatGPT 网页双向桥接在线 · 可直接通过 Chrome 咨询'
                            : '请先连接 Chrome v0.4.0 扩展并打开 chatgpt.com'
                          : st === 'unavailable'
                            ? `${p.name} 当前不可用`
                            : `使用 ${p.name} 执行本次跨 Agent 咨询`
                      }
                      onClick={() => setTargetProviderId(p.id)}
                    >
                      <span className={'uaw-dot is-' + st} />
                      <RuntimeMark providerId={p.id} size={14} />
                      <span>{p.name}</span>
                      {isCross && <span className="uaw-consult-cross-tag">跨 Agent</span>}
                    </button>
                  )
                })}
              </div>
            </div>

            {isTargetWebBridge ? (
              <div className="uaw-consult-model-slot uaw-consult-web-slot" data-uaw-consult-web-status>
                <WebModelEffortPicker onBusyChange={setWebConfigBusy} disabled={!webBridgeConnected || running} initialConfig={targetConfig}
                  onApplied={cfg => { setTargetConfig(cfg); setTargetModel(cfg.current.model); setTargetEffort(cfg.current.effort) }} />
                <span className="uaw-consult-web-pill">
                  <GlobeIcon size={12} />
                  <span>Chrome 已登录 ChatGPT 网页</span>
                </span>
                <span
                  className={
                    'uaw-consult-bridge-status ' + (webBridgeConnected ? 'is-online' : 'is-offline')
                  }
                >
                  <span className={'uaw-dot ' + (webBridgeConnected ? 'is-ready' : 'is-auth_required')} />
                  <span>
                    {webBridgeConnected
                      ? webOpenTabCount > 0
                        ? `网页双向桥接在线 · ${webOpenTabCount} 标签页`
                        : '网页双向桥接在线'
                      : '请先连接 Chrome 扩展并打开 chatgpt.com'}
                  </span>
                </span>
              </div>
            ) : (
              targetConfig &&
              (targetConfig.models?.length > 0 || targetConfig.efforts?.length > 0) && (
                <div className="uaw-consult-model-slot">
                  <ModelEffortPicker
                    models={targetConfig.models || []}
                    model={targetModel}
                    efforts={targetConfig.efforts || []}
                    effort={targetEffort}
                    disabled={running}
                    placement="bottom"
                    align="end"
                    onModelChange={setTargetModel}
                    onEffortChange={setTargetEffort}
                  />
                </div>
              )
            )}
          </div>

          {/* Row 2: Consultation Purpose Pills */}
          <div className="uaw-consult-purposes" role="radiogroup" aria-label="咨询模式">
            {CONSULT_PURPOSES.map((m) => {
              const active = purpose === m.id
              return (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-uaw-consult-purpose={m.id}
                  disabled={running}
                  className={'uaw-consult-purpose-card' + (active ? ' is-active' : '')}
                  onClick={() => setPurpose(m.id)}
                >
                  <div className="uaw-consult-purpose-top">
                    <strong>{m.label}</strong>
                    {active && <CheckIcon size={13} className="uaw-consult-purpose-check" />}
                  </div>
                  <small>{m.desc}</small>
                </button>
              )
            })}
          </div>

          {/* Row 3: Optional Synced ChatGPT Web Context Picker */}
          <div className="uaw-consult-refs">
            <div className="uaw-consult-refs-head">
              <span className="uaw-consult-refs-title">
                <GlobeIcon size={13} />
                <span>附带已同步的 ChatGPT 网页讨论作为参考上下文</span>
                {selectedRefKeys.length > 0 && (
                  <span className="uaw-consult-ref-count">已选 {selectedRefKeys.length} 条</span>
                )}
              </span>
              <div className="uaw-consult-refs-tools">
                {chatgptSessions.length > 5 && (
                  <input
                    type="search"
                    className="uaw-consult-ref-search"
                    placeholder="筛选 ChatGPT 会话…"
                    value={refFilter}
                    onChange={(e) => setRefFilter(e.target.value)}
                  />
                )}
                {selectedRefKeys.length > 0 && (
                  <button
                    type="button"
                    className="uaw-tiny-btn"
                    disabled={running}
                    onClick={() => setSelectedRefKeys([])}
                  >
                    清空选择
                  </button>
                )}
              </div>
            </div>

            {chatgptSessions.length === 0 ? (
              <div className="uaw-consult-refs-empty">
                暂无已同步的 ChatGPT 网页会话（可在「设置 → 协作与扩展」通过 Chrome 扩展同步或手动导入）
              </div>
            ) : (
              <div className="uaw-consult-ref-chips" role="group" aria-label="ChatGPT 网页参考会话">
                {filteredChatGpt.slice(0, 12).map((s) => {
                  const key = s.sessionKey || `chatgpt-web:local:${s.nativeSessionId || s.id}`
                  const selected = selectedRefKeys.includes(key)
                  const title = s.title || 'ChatGPT 网页会话'
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={selected}
                      data-uaw-consult-ref={key}
                      disabled={running}
                      className={'uaw-consult-ref-chip' + (selected ? ' is-selected' : '')}
                      title={`${title}${s.model ? ` · ${s.model}` : ''}${s.messageCount ? ` · ${s.messageCount} 条消息` : ''}`}
                      onClick={() => toggleRefKey(key)}
                    >
                      {selected && <CheckIcon size={11} className="uaw-consult-ref-ic" />}
                      <span className="uaw-consult-ref-text">{title}</span>
                      {s.messageCount > 0 && <small>{s.messageCount}条</small>}
                    </button>
                  )
                })}
                {filteredChatGpt.length === 0 && (
                  <span className="uaw-consult-refs-empty">未匹配到包含「{refFilter}」的 ChatGPT 会话</span>
                )}
              </div>
            )}
          </div>

          {/* Row 4: Draft Editor + Side-by-Side / Stacked Result Card */}
          <div className={'uaw-consult-workspace' + (showSplit ? ' is-split' : '')}>
            <div className="uaw-consult-pane">
              <div className="uaw-consult-pane-head">
                <label htmlFor="uaw-consult-draft-input" className="uaw-consult-pane-title">
                  原始 Prompt 草稿
                </label>
                <span className="uaw-consult-pane-meta">{promptInput.trim().length} 字</span>
              </div>
              <textarea
                id="uaw-consult-draft-input"
                ref={inputRef}
                data-uaw-consult-input
                className="uaw-input uaw-consult-textarea"
                rows={showSplit ? 8 : 5}
                disabled={running}
                value={promptInput}
                placeholder={
                  purpose === 'optimize_prompt'
                    ? '输入你的初步想法、问题或待润色指令，例如：帮我重构右侧 Git 面板并补上回归测试…'
                    : purpose === 'second_opinion'
                      ? '粘贴你正在权衡的架构设计或技术方案，让另一 Agent 给出独立第二意见…'
                      : '粘贴当前实现计划、关键改动或疑难问题，请另一 Agent 做独立审查…'
                }
                onChange={(e) => setPromptInput(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposingEvent(e)) return
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault()
                    void runConsult()
                  }
                }}
              />
              <div className="uaw-consult-pane-hint">按 ⌘/Ctrl + Enter 快速开始咨询</div>
            </div>

            {showSplit && (
              <div className="uaw-consult-pane is-result-pane">
                <div className="uaw-consult-pane-head">
                  <span className="uaw-consult-pane-title">
                    {activePurposeObj.resultHeading}
                  </span>
                  <div className="uaw-consult-result-meta">
                    {running ? (
                      <span className="uaw-consult-timer">
                        <ClockIcon size={12} />
                        <span>{(elapsedMs / 1000).toFixed(1)}s</span>
                      </span>
                    ) : (
                      result && (
                        <>
                          {resultProvider && (
                            <span className="uaw-tag">
                              {resultProvider.shortName || resultProvider.name}
                            </span>
                          )}
                          {result.targetModel && <span className="uaw-tag">{result.targetModel}</span>}
                          {result.durationMs > 0 && (
                            <span className="uaw-tag">{formatDuration(result.durationMs)}</span>
                          )}
                          <button
                            type="button"
                            className="uaw-tiny-btn"
                            title="复制结果"
                            onClick={() => void handleCopyResult()}
                          >
                            {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                            <span>{copied ? '已复制' : '复制'}</span>
                          </button>
                        </>
                      )
                    )}
                  </div>
                </div>

                {running ? (
                  <div className="uaw-consult-loading" data-uaw-consult-loading>
                    <span className="uaw-spin-sm" />
                    <strong>
                      正在咨询 {targetProvider?.name || targetProviderId}…
                    </strong>
                    <small>
                      {activePurposeObj.label}
                      {targetModel ? ` · ${targetModel}` : ''}
                      {selectedRefKeys.length > 0 ? ` · 附带 ${selectedRefKeys.length} 条 ChatGPT 上下文` : ''}
                    </small>
                  </div>
                ) : (
                  <>
                    <textarea
                      data-uaw-consult-result
                      className="uaw-input uaw-consult-textarea is-result"
                      rows={8}
                      value={resultText}
                      placeholder="咨询结果为空"
                      onChange={(e) => setResultText(e.target.value)}
                    />

                    {result?.warning && (
                      <div className="uaw-notice is-error uaw-consult-warn">{result.warning}</div>
                    )}

                    {result?.rationale && (
                      <details className="uaw-consult-rationale" data-uaw-consult-rationale>
                        <summary>
                          <ChevronRightIcon size={13} className="uaw-consult-rat-chev" />
                          <span>优化说明 (Rationale)</span>
                        </summary>
                        <div className="uaw-consult-rat-body">{result.rationale}</div>
                      </details>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          {error && (
            <div className="uaw-notice is-error" role="alert">
              {error}
            </div>
          )}

          {/* Footer Action Bar */}
          <footer className="uaw-modal-foot uaw-consult-foot">
            <button
              type="button"
              className="uaw-btn uaw-btn-secondary"
              disabled={running}
              onClick={onClose}
            >
              取消
            </button>

            <div className="uaw-consult-foot-right">
              {result && !running ? (
                <>
                  <button
                    type="button"
                    className="uaw-btn uaw-btn-secondary"
                    data-uaw-consult-rerun
                    disabled={(!promptInput.trim() && selectedRefKeys.length === 0) || !targetProviderId}
                    onClick={() => void runConsult()}
                  >
                    <RefreshIcon size={13} />
                    <span>重新生成</span>
                  </button>
                  <button
                    type="button"
                    className="uaw-btn"
                    data-uaw-consult-apply
                    disabled={!resultText.trim()}
                    onClick={handleApply}
                  >
                    <CheckIcon size={14} />
                    <span>填入输入框</span>
                  </button>
                  {onSendPrompt && (
                    <button
                      type="button"
                      className="uaw-btn uaw-btn-primary"
                      data-uaw-consult-send
                      disabled={!resultText.trim()}
                      onClick={handleSend}
                    >
                      <ArrowUpIcon size={14} />
                      <span>采用并直接发送</span>
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  className="uaw-btn uaw-btn-primary"
                  data-uaw-consult-run
                  disabled={running || webConfigBusy || (!promptInput.trim() && selectedRefKeys.length === 0) || !targetProviderId}
                  onClick={() => void runConsult()}
                >
                  {running ? (
                    <>
                      <span className="uaw-spin-xs uaw-consult-btn-spin" />
                      <span>咨询中 ({(elapsedMs / 1000).toFixed(1)}s)…</span>
                    </>
                  ) : (
                    <>
                      <SparklesIcon size={14} />
                      <span>开始跨 Agent 咨询</span>
                    </>
                  )}
                </button>
              )}
            </div>
          </footer>
        </div>
      </div>
    </div>
  )
}
