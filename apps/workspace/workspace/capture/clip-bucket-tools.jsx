/**
 * Reusable Clip Auto-Bucketing & Bucket Management UI (`clip-bucket-tools.jsx`).
 *
 * Exports:
 * - `ClipAutoBucketSettingsSection` — Shared by `UnifiedSettingsModal` (Library tab) and `ClipBucketModal`
 * - `ClipItemMoveMenu` — Viewport-safe portal popover on each `ClipCard` for one-click move / AI classify
 * - `ClipBucketModal` — 4-tab modal (`智能分桶` / `桶管理` / `分桶规则` / `分桶设置`)
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { createImeCompositionTracker, isImeComposingEvent } from '../shared/ime-guard.mjs'
import { LibraryStripTabs } from '../library/library-tabs.jsx'
import { SwitchControl } from '../shell/settings-controls.jsx'

const MODE_OPTIONS = [
  { id: 'rules-first', label: '规则优先 + AI 兜底（推荐）' },
  { id: 'llm', label: '始终使用 AI 判断' },
  { id: 'rules-only', label: '仅本地规则（离线 · 零开销）' },
]

const SOURCE_OPTIONS = [
  { id: 'dsh', label: 'DSH 内置模型（推荐 · 低延迟）' },
  { id: 'openai-compat', label: 'OpenAI 兼容接口 / .env' },
  { id: 'agent-hub', label: 'AgentHub 运行时（Codex / Antigravity / DSH）' },
]

const TARGET_OPTIONS = [
  { id: 'notes', label: '普通笔记' },
  { id: 'journal', label: '具身日志' },
  { id: 'research-notes', label: '研究笔记' },
  { id: 'auto', label: '自动推荐' },
]

function parseCsvList(raw = '') {
  return String(raw || '')
    .split(/[,，、;；\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function formatMethodBadge(entry) {
  if (!entry) return ''
  if (entry.method === 'rule') return '规则'
  if (entry.method === 'llm') {
    const pct = typeof entry.confidence === 'number' ? ` ${Math.round(entry.confidence * 100)}%` : ''
    return `AI${pct}`
  }
  return '手动'
}

export function formatBucketMetaTooltip(meta) {
  if (!meta) return ''
  const parts = []
  if (meta.method === 'rule') parts.push('自动规则分桶')
  else if (meta.method === 'llm') parts.push('AI 自动分桶')
  else parts.push('手动分桶')
  if (meta.source && meta.source !== 'rule') {
    parts.push(`${meta.source}${meta.model ? ' / ' + meta.model : ''}`)
  }
  if (typeof meta.confidence === 'number' && meta.method === 'llm') {
    parts.push(`置信度 ${Math.round(meta.confidence * 100)}%`)
  }
  if (meta.reason) parts.push(meta.reason)
  return parts.join(' · ')
}

function basketLabel(b) {
  return `${b.status === 'archived' ? '[归档] ' : ''}${b.title || '空收集篮'}`
}

async function defaultClipCall(binding, op, payload = {}) {
  const res = await fetch('api/siling.clip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: binding, op, ...payload }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '随手剪藏服务暂不可用')
  return data
}

/**
 * Shared auto-bucketing settings form used in both `UnifiedSettingsPanels`
 * and `ClipBucketModal` (so standalone `?view=clip` popup works seamlessly too).
 */
export function ClipAutoBucketSettingsSection({
  autoBucket,
  modelSources = null,
  modelsLoading = false,
  saving = false,
  onLoadModels,
  onSaveAutoBucket,
  onTestConnection,
}) {
  const [enabled, setEnabled] = useState(Boolean(autoBucket?.enabled))
  const [autoOnIngest, setAutoOnIngest] = useState(autoBucket?.autoOnIngest !== false)
  const [mode, setMode] = useState(autoBucket?.mode || 'rules-first')
  const [source, setSource] = useState(autoBucket?.source || 'dsh')
  const [dshModel, setDshModel] = useState(autoBucket?.dshModel || '')
  const [hubProviderId, setHubProviderId] = useState(autoBucket?.hubProviderId || '')
  const [hubModel, setHubModel] = useState(autoBucket?.hubModel || '')
  const [openaiBaseUrl, setOpenaiBaseUrl] = useState(autoBucket?.openai?.baseUrl || '')
  const [openaiModel, setOpenaiModel] = useState(autoBucket?.openai?.model || '')
  const [openaiApiKey, setOpenaiApiKey] = useState('')
  const [clearApiKey, setClearApiKey] = useState(false)
  const [allowCreateBucket, setAllowCreateBucket] = useState(autoBucket?.allowCreateBucket !== false)
  const [maxActiveBuckets, setMaxActiveBuckets] = useState(Number(autoBucket?.maxActiveBuckets) || 12)
  const [minConfidence, setMinConfidence] = useState(
    Math.round(((typeof autoBucket?.minConfidence === 'number' ? autoBucket.minConfidence : 0.65) * 100)),
  )
  const [timeoutSec, setTimeoutSec] = useState(Math.round((Number(autoBucket?.timeoutMs) || 15000) / 1000))
  const [dirty, setDirty] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState(null)
  const [localError, setLocalError] = useState('')

  useEffect(() => {
    if (!autoBucket) return
    setEnabled(Boolean(autoBucket.enabled))
    setAutoOnIngest(autoBucket.autoOnIngest !== false)
    setMode(autoBucket.mode || 'rules-first')
    setSource(autoBucket.source || 'dsh')
    setDshModel(autoBucket.dshModel || '')
    setHubProviderId(autoBucket.hubProviderId || '')
    setHubModel(autoBucket.hubModel || '')
    setOpenaiBaseUrl(autoBucket.openai?.baseUrl || '')
    setOpenaiModel(autoBucket.openai?.model || '')
    setOpenaiApiKey('')
    setClearApiKey(false)
    setAllowCreateBucket(autoBucket.allowCreateBucket !== false)
    setMaxActiveBuckets(Number(autoBucket.maxActiveBuckets) || 12)
    setMinConfidence(
      Math.round((typeof autoBucket.minConfidence === 'number' ? autoBucket.minConfidence : 0.65) * 100),
    )
    setTimeoutSec(Math.round((Number(autoBucket.timeoutMs) || 15000) / 1000))
    setDirty(false)
  }, [autoBucket])

  const markDirty = (fn) => (val) => {
    fn(val)
    setDirty(true)
    setTestResult(null)
    setLocalError('')
  }

  const dshSource = useMemo(
    () => (Array.isArray(modelSources) ? modelSources.find((s) => s.id === 'dsh') : null),
    [modelSources],
  )
  const openaiSource = useMemo(
    () => (Array.isArray(modelSources) ? modelSources.find((s) => s.id === 'openai-compat') : null),
    [modelSources],
  )
  const hubSource = useMemo(
    () => (Array.isArray(modelSources) ? modelSources.find((s) => s.id === 'agent-hub') : null),
    [modelSources],
  )
  const activeHubProvider = useMemo(() => {
    const list = hubSource?.providers || []
    return list.find((p) => p.id === hubProviderId) || list.find((p) => p.available) || list[0] || null
  }, [hubSource, hubProviderId])

  const buildPayload = () => ({
    enabled,
    autoOnIngest,
    mode,
    source,
    dshModel,
    hubProviderId,
    hubModel,
    openai: {
      baseUrl: openaiBaseUrl.trim(),
      model: openaiModel.trim(),
      ...(clearApiKey ? { clearApiKey: true } : openaiApiKey.trim() ? { apiKey: openaiApiKey.trim() } : {}),
    },
    allowCreateBucket,
    maxActiveBuckets: Math.max(2, Math.min(28, Number(maxActiveBuckets) || 12)),
    minConfidence: Math.max(0.2, Math.min(0.98, (Number(minConfidence) || 65) / 100)),
    timeoutMs: Math.max(4000, Math.min(90000, (Number(timeoutSec) || 15) * 1000)),
  })

  async function handleSave(e) {
    e?.preventDefault?.()
    setLocalError('')
    try {
      await onSaveAutoBucket?.(buildPayload())
      setOpenaiApiKey('')
      setClearApiKey(false)
      setDirty(false)
    } catch (err) {
      setLocalError(err?.message || '保存自动分桶设置失败')
    }
  }

  async function handleTest() {
    if (!onTestConnection) return
    setTesting(true)
    setLocalError('')
    setTestResult(null)
    try {
      const res = await onTestConnection(buildPayload())
      setTestResult(res)
    } catch (err) {
      setLocalError(err?.message || '连接测试失败')
    } finally {
      setTesting(false)
    }
  }

  const openaiCfg = autoBucket?.openai || {}
  const activeSourceMeta = Array.isArray(modelSources) ? modelSources.find((s) => s.id === source) : null

  return (
    <form className="qc-ab-form" onSubmit={handleSave} data-clip-autobucket-settings="">
      {localError && (
        <div className="qc-ab-alert is-error" role="alert">
          <span>{localError}</span>
          <button type="button" onClick={() => setLocalError('')}>
            关闭
          </button>
        </div>
      )}
      {testResult && (
        <div className="qc-ab-alert is-ok" role="status">
          <span>
            连接正常 · {testResult.source}
            {testResult.model ? ` / ${testResult.model}` : ''}
            {typeof testResult.latencyMs === 'number' ? ` · ${testResult.latencyMs}ms` : ''}
          </span>
        </div>
      )}

      <div className="uaw-switch-list qc-ab-switches">
        <SwitchControl
          label="启用自动化分桶"
          desc="自动按本地规则或所选 AI 模型为剪藏片段归入对应收集篮。"
          checked={enabled}
          disabled={saving}
          dataAttr="data-clip-autobucket-enabled"
          onChange={markDirty(setEnabled)}
        />
        <SwitchControl
          label="新剪藏入篮时自动分桶"
          desc="仅在未手动指定目标桶时触发；规则即时生效，AI 在后台静默分桶不阻塞快捷剪藏。"
          checked={autoOnIngest}
          disabled={saving || !enabled}
          onChange={markDirty(setAutoOnIngest)}
        />
        <SwitchControl
          label="允许自动新建收集篮"
          desc="当片段与所有已有活跃桶都不匹配时，允许 AI 按主题创建简短命名的新桶。"
          checked={allowCreateBucket}
          disabled={saving}
          onChange={markDirty(setAllowCreateBucket)}
        />
      </div>

      <div className="qc-ab-grid">
        <label className="qc-ab-field">
          <span>分桶策略</span>
          <select
            aria-label="分桶策略"
            value={mode}
            disabled={saving}
            onChange={(e) => markDirty(setMode)(e.target.value)}
          >
            {MODE_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>

        <label className="qc-ab-field">
          <span className="qc-ab-field-label-row">
            <span>模型来源</span>
            {activeSourceMeta && (
              <span className={'qc-ab-state-dot' + (activeSourceMeta.available ? ' is-ok' : '')}>
                {activeSourceMeta.available ? '可用' : '未就绪'}
              </span>
            )}
          </span>
          <select
            aria-label="分桶模型来源"
            value={source}
            disabled={saving || mode === 'rules-only'}
            onChange={(e) => markDirty(setSource)(e.target.value)}
          >
            {SOURCE_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {mode !== 'rules-only' && source === 'dsh' && (
        <div className="qc-ab-subpanel">
          <label className="qc-ab-field">
            <span>DSH 模型</span>
            <select
              aria-label="DSH 分桶模型"
              value={dshModel}
              disabled={saving}
              onChange={(e) => markDirty(setDshModel)(e.target.value)}
            >
              <option value="">
                跟随 DSH 默认模型{dshSource?.defaultModel ? `（${dshSource.defaultModel}）` : ''}
              </option>
              {(dshSource?.models || []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.providerName ? `${m.providerName} · ` : ''}
                  {m.name}
                </option>
              ))}
            </select>
          </label>
          {!dshSource?.available && modelSources && (
            <p className="qc-ab-hint">暂未检测到 DSH 内置模型服务，请先在「模型与 API」配置或切换至 OpenAI 兼容接口。</p>
          )}
        </div>
      )}

      {mode !== 'rules-only' && source === 'openai-compat' && (
        <div className="qc-ab-subpanel">
          <div className="qc-ab-grid">
            <label className="qc-ab-field">
              <span>API Base URL</span>
              <input
                type="text"
                aria-label="OpenAI 兼容接口地址"
                placeholder={openaiSource?.envBaseUrl || openaiCfg.envBaseUrl || 'https://api.openai.com/v1'}
                value={openaiBaseUrl}
                disabled={saving}
                onChange={(e) => markDirty(setOpenaiBaseUrl)(e.target.value)}
              />
            </label>
            <label className="qc-ab-field">
              <span>模型名称</span>
              <input
                type="text"
                aria-label="OpenAI 兼容模型名称"
                placeholder={openaiSource?.envModel || openaiCfg.envModel || '例如 gpt-4o-mini / deepseek-chat'}
                value={openaiModel}
                disabled={saving}
                onChange={(e) => markDirty(setOpenaiModel)(e.target.value)}
              />
            </label>
          </div>
          <div className="qc-ab-key-row">
            <label className="qc-ab-field" style={{ flex: 1 }}>
              <span className="qc-ab-field-label-row">
                <span>API Key（可选覆盖 .env）</span>
                {openaiCfg.hasApiKey && !clearApiKey && (
                  <span className="qc-ab-hint-inline">已保存：{openaiCfg.apiKeyHint || '••••'}</span>
                )}
                {!openaiCfg.hasApiKey && (openaiSource?.hasEnvKey || openaiCfg.hasEnvKey) && (
                  <span className="qc-ab-hint-inline is-ok">已检测到 .env 密钥</span>
                )}
                {clearApiKey && <span className="qc-ab-hint-inline is-warn">保存后将清除已存密钥</span>}
              </span>
              <input
                type="password"
                autoComplete="new-password"
                aria-label="OpenAI 兼容 API Key"
                placeholder={
                  openaiCfg.hasApiKey
                    ? '留空保留已保存密钥'
                    : openaiSource?.hasEnvKey || openaiCfg.hasEnvKey
                      ? '留空使用 .env 中的 SILING_LLM_API_KEY / OPENAI_API_KEY'
                      : 'sk-...'
                }
                value={openaiApiKey}
                disabled={saving}
                onChange={(e) => {
                  setClearApiKey(false)
                  markDirty(setOpenaiApiKey)(e.target.value)
                }}
              />
            </label>
            {openaiCfg.hasApiKey && !clearApiKey && (
              <button
                type="button"
                className="qc-ab-clear-key-btn"
                disabled={saving}
                onClick={() => {
                  setClearApiKey(true)
                  setOpenaiApiKey('')
                  setDirty(true)
                }}
              >
                清除密钥
              </button>
            )}
          </div>
          <p className="qc-ab-hint">密钥仅以 0600 权限保存在本机 data/runtime/clips/config.json，界面永远只显示脱敏提示。</p>
        </div>
      )}

      {mode !== 'rules-only' && source === 'agent-hub' && (
        <div className="qc-ab-subpanel">
          <div className="qc-ab-grid">
            <label className="qc-ab-field">
              <span>AgentHub 运行时</span>
              <select
                aria-label="AgentHub 分桶运行时"
                value={hubProviderId}
                disabled={saving}
                onChange={(e) => {
                  markDirty(setHubProviderId)(e.target.value)
                  setHubModel('')
                }}
              >
                <option value="">自动选择可用运行时</option>
                {(hubSource?.providers || []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}（{p.available ? '在线' : '未连接'}）
                  </option>
                ))}
              </select>
            </label>
            <label className="qc-ab-field">
              <span>运行时模型</span>
              <select
                aria-label="AgentHub 分桶模型"
                value={hubModel}
                disabled={saving}
                onChange={(e) => markDirty(setHubModel)(e.target.value)}
              >
                <option value="">跟随运行时默认模型</option>
                {(activeHubProvider?.models || []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="qc-ab-hint">通过 AgentHub 创建只读临时会话完成分类并自动归档，不会污染侧栏会话列表；延迟通常高于直连 DSH/API。</p>
        </div>
      )}

      <div className="qc-ab-grid is-three">
        <label className="qc-ab-field">
          <span>活跃桶上限</span>
          <input
            type="number"
            min={2}
            max={28}
            aria-label="活跃桶上限"
            value={maxActiveBuckets}
            disabled={saving}
            onChange={(e) => markDirty(setMaxActiveBuckets)(e.target.value)}
          />
        </label>
        <label className="qc-ab-field">
          <span>最低置信度 (%)</span>
          <input
            type="number"
            min={20}
            max={98}
            aria-label="最低置信度百分比"
            value={minConfidence}
            disabled={saving}
            onChange={(e) => markDirty(setMinConfidence)(e.target.value)}
          />
        </label>
        <label className="qc-ab-field">
          <span>超时时间 (秒)</span>
          <input
            type="number"
            min={4}
            max={90}
            aria-label="分桶超时秒数"
            value={timeoutSec}
            disabled={saving}
            onChange={(e) => markDirty(setTimeoutSec)(e.target.value)}
          />
        </label>
      </div>

      <div className="qc-ab-actions">
        <button type="submit" className="lw-primary" disabled={saving || (!dirty && !openaiApiKey && !clearApiKey)}>
          {saving ? '保存中…' : dirty ? '保存分桶设置*' : '保存分桶设置'}
        </button>
        {onTestConnection && (
          <button type="button" disabled={saving || testing} onClick={handleTest}>
            {testing ? '测试中…' : '测试连接'}
          </button>
        )}
        {onLoadModels && (
          <button type="button" disabled={modelsLoading} onClick={onLoadModels}>
            {modelsLoading ? '刷新中…' : '刷新模型列表'}
          </button>
        )}
      </div>
    </form>
  )
}

/**
 * Viewport-safe portal popover rendered on each `ClipCard`'s "移桶" button.
 */
export function ClipItemMoveMenu({
  anchorEl,
  item,
  basketId,
  baskets = [],
  binding,
  onClose,
  onMoveToBasket,
  onClassified,
}) {
  const popRef = useRef(null)
  const newInputRef = useRef(null)
  const imeRef = useRef(null)
  if (!imeRef.current) imeRef.current = createImeCompositionTracker()
  const [coords, setCoords] = useState({ top: 64, left: 64 })
  const [query, setQuery] = useState('')
  const [newTitle, setNewTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [suggestion, setSuggestion] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    const updatePos = () => {
      if (!anchorEl) return
      const rect = anchorEl.getBoundingClientRect()
      const menuW = 264
      const estH = 340
      let left = rect.right - menuW
      if (left < 12) left = Math.max(12, rect.left)
      if (left + menuW > window.innerWidth - 12) left = window.innerWidth - menuW - 12
      let top = rect.bottom + 6
      if (top + estH > window.innerHeight - 12 && rect.top > estH) {
        top = Math.max(12, rect.top - estH)
      }
      setCoords({ top, left })
    }
    updatePos()
    window.addEventListener('resize', updatePos)
    window.addEventListener('scroll', updatePos, true)
    return () => {
      window.removeEventListener('resize', updatePos)
      window.removeEventListener('scroll', updatePos, true)
    }
  }, [anchorEl])

  useEffect(() => {
    const onPointer = (e) => {
      if (popRef.current?.contains(e.target) || anchorEl?.contains(e.target)) return
      onClose?.()
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose?.()
        anchorEl?.focus?.()
      }
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [anchorEl, onClose])

  const orderedBaskets = useMemo(() => {
    const active = baskets.filter((b) => b.status !== 'archived')
    const archived = baskets.filter((b) => b.status === 'archived')
    const q = query.trim().toLowerCase()
    return [...active, ...archived].filter(
      (b) => !q || String(b.title || '').toLowerCase().includes(q) || (b.keywords || []).some((k) => k.toLowerCase().includes(q)),
    )
  }, [baskets, query])

  async function handleRecommend() {
    setBusy(true)
    setError('')
    try {
      const res = await defaultClipCall(binding, 'classifyItem', {
        basketId,
        itemId: item.id,
        apply: false,
      })
      if (res.llmError) setError(res.llmError)
      setSuggestion(res.suggestion || null)
    } catch (err) {
      setError(err?.message || 'AI 推荐失败')
    } finally {
      setBusy(false)
    }
  }

  async function handleApplySuggestion() {
    if (!suggestion || suggestion.decision === 'keep' || suggestion.unchanged) return
    setBusy(true)
    setError('')
    try {
      const res = await defaultClipCall(binding, 'applyBucketPlan', {
        plan: [{ ...suggestion, fromBasketId: basketId }],
      })
      onClassified?.(res, suggestion)
      onClose?.()
    } catch (err) {
      setError(err?.message || '应用推荐失败')
    } finally {
      setBusy(false)
    }
  }

  const submitNew = async () => {
    const clean = newTitle.trim()
    if (!clean || busy) return
    setBusy(true)
    try {
      await onMoveToBasket?.({ itemId: item.id, createNew: true, newTitle: clean })
      onClose?.()
    } catch (err) {
      setError(err?.message || '新建并移桶失败')
    } finally {
      setBusy(false)
    }
  }

  const suggestedTargetTitle = useMemo(() => {
    if (!suggestion) return ''
    if (suggestion.createNew) return `新建「${suggestion.newTitle}」`
    if (suggestion.decision === 'existing') {
      const match = baskets.find((b) => b.id === suggestion.basketId)
      return match ? `「${match.title}」` : '已有桶'
    }
    return '保留当前桶'
  }, [suggestion, baskets])

  const node = (
    <div
      ref={popRef}
      className="qc-move-popover"
      role="dialog"
      aria-label="移动片段到其他收集篮"
      style={{ top: `${coords.top}px`, left: `${coords.left}px` }}
    >
      <div className="qc-move-head">
        <strong>移入收集篮</strong>
        <button type="button" className="qc-move-close" aria-label="关闭移桶菜单" onClick={onClose}>
          ✕
        </button>
      </div>

      <button type="button" className="qc-move-ai-btn" disabled={busy} onClick={handleRecommend}>
        {busy ? '正在判断…' : '✦ AI / 规则推荐分桶'}
      </button>

      {error && (
        <div className="qc-ab-alert is-error is-compact" role="alert">
          <span>{error}</span>
        </div>
      )}

      {suggestion && (
        <div className="qc-move-suggestion">
          <div className="qc-move-sug-top">
            <span className="qc-bucket-method-pill">{formatMethodBadge(suggestion)}</span>
            <strong>{suggestedTargetTitle}</strong>
          </div>
          {suggestion.reason && <p>{suggestion.reason}</p>}
          {suggestion.decision !== 'keep' && !suggestion.unchanged && (
            <button type="button" className="lw-primary" disabled={busy} onClick={handleApplySuggestion}>
              应用推荐
            </button>
          )}
        </div>
      )}

      {baskets.length > 5 && (
        <input
          className="qc-move-filter"
          placeholder="筛选桶名称或关键词…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}

      <div className="qc-move-list">
        {orderedBaskets.map((b) => {
          const isCurrent = b.id === basketId
          return (
            <button
              key={b.id}
              type="button"
              className={'qc-move-item' + (isCurrent ? ' is-current' : '')}
              disabled={busy || isCurrent}
              onClick={async () => {
                setBusy(true)
                try {
                  await onMoveToBasket?.({ itemId: item.id, toBasketId: b.id })
                  onClose?.()
                } catch (err) {
                  setError(err?.message || '移动失败')
                } finally {
                  setBusy(false)
                }
              }}
            >
              <span className="qc-move-item-title">{basketLabel(b)}</span>
              <span className="qc-move-item-count">{isCurrent ? '当前' : b.count}</span>
            </button>
          )
        })}
        {orderedBaskets.length === 0 && <p className="qc-move-empty">无匹配收集篮</p>}
      </div>

      <div className="qc-move-new">
        <input
          ref={newInputRef}
          aria-label="新建收集篮名称"
          placeholder="输入新桶名回车建桶…"
          value={newTitle}
          onChange={(e) => setNewTitle(e.target.value)}
          onCompositionStart={imeRef.current.onCompositionStart}
          onCompositionUpdate={imeRef.current.onCompositionUpdate}
          onCompositionEnd={imeRef.current.onCompositionEnd}
          onKeyDown={(e) => {
            if (imeRef.current.shouldIgnoreKeyDown(e)) return
            if (e.key === 'Enter') {
              e.preventDefault()
              submitNew()
            }
          }}
        />
        <button type="button" disabled={busy || !newTitle.trim()} onClick={submitNew}>
          建桶
        </button>
      </div>
    </div>
  )

  return typeof document !== 'undefined' && document.body ? createPortal(node, document.body) : node
}

/**
 * 4-Tab Bucket Tools Modal (`smart` / `manage` / `rules` / `settings`).
 */
export function ClipBucketModal({
  open,
  initialTab = 'smart',
  binding,
  data,
  selectedItemIds = [],
  onClose,
  onAppliedSnapshot,
  onNotify,
}) {
  const [tab, setTab] = useState(initialTab)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [infoMsg, setInfoMsg] = useState('')

  // Model catalog
  const [modelSources, setModelSources] = useState(null)
  const [modelsLoading, setModelsLoading] = useState(false)

  // Tab 1: Smart auto-bucket preview state
  const [runMode, setRunMode] = useState('')
  const [runSource, setRunSource] = useState('')
  const [runModel, setRunModel] = useState('')
  const [previewScope, setPreviewScope] = useState('all') // 'all' | 'selected'
  const [planRows, setPlanRows] = useState([])
  const [planMeta, setPlanMeta] = useState(null)
  const [previewLoading, setPreviewLoading] = useState(false)

  // Tab 2: Basket manager state
  const [basketFilter, setBasketFilter] = useState('all')
  const [basketQuery, setBasketQuery] = useState('')
  const [editingBasketId, setEditingBasketId] = useState('')
  const [basketDraft, setBasketDraft] = useState({ title: '', description: '', keywords: '', target: 'notes' })
  const [mergeSourceId, setMergeSourceId] = useState('')
  const [mergeTargetId, setMergeTargetId] = useState('')
  const [mergeDeleteSource, setMergeDeleteSource] = useState(false)
  const [deletingBasketId, setDeletingBasketId] = useState('')
  const [deleteMoveTargetId, setDeleteMoveTargetId] = useState('')
  const [newBasketForm, setNewBasketForm] = useState(null)

  // Tab 3: Rules editor state
  const [rulesDraft, setRulesDraft] = useState([])
  const [rulesDirty, setRulesDirty] = useState(false)
  const [ruleForm, setRuleForm] = useState(null)

  const modalRef = useRef(null)
  const prevFocusRef = useRef(null)
  const baskets = data?.baskets || []
  const currentBasket = data?.basket || null
  const autoBucketCfg = data?.config?.autoBucket || null

  const loadModels = useCallback(async () => {
    setModelsLoading(true)
    try {
      const res = await defaultClipCall(binding, 'listModels')
      setModelSources(res.sources || [])
    } catch {
      // Leave null; settings form handles fallback cleanly
    } finally {
      setModelsLoading(false)
    }
  }, [binding])

  useEffect(() => {
    if (!open) return
    prevFocusRef.current = document.activeElement
    setTab(initialTab || 'smart')
    setError('')
    setInfoMsg('')
    setPreviewScope(selectedItemIds.length > 0 ? 'selected' : 'all')
    setRunMode(autoBucketCfg?.mode || 'rules-first')
    setRunSource(autoBucketCfg?.source || 'dsh')
    setRunModel('')
    setPlanRows([])
    setPlanMeta(null)
    setEditingBasketId('')
    setMergeSourceId('')
    setDeletingBasketId('')
    setNewBasketForm(null)
    setRulesDraft(Array.isArray(autoBucketCfg?.rules) ? autoBucketCfg.rules.map((r) => ({ ...r })) : [])
    setRulesDirty(false)
    setRuleForm(null)
    void loadModels()

    // Lock background scroll while dialog is open
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    requestAnimationFrame(() => modalRef.current?.focus?.())
    const onKey = (e) => {
      if (e.key === 'Escape' && !isImeComposingEvent(e)) {
        e.stopPropagation()
        onClose?.()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', onKey)
      prevFocusRef.current?.focus?.()
    }
  }, [open, initialTab])

  const runPreview = useCallback(
    async (overrides = {}) => {
      if (!currentBasket?.items?.length) {
        setPlanRows([])
        setPlanMeta(null)
        return
      }
      setPreviewLoading(true)
      setError('')
      setInfoMsg('')
      try {
        const useScope = overrides.scope || previewScope
        const itemIds = useScope === 'selected' && selectedItemIds.length > 0 ? selectedItemIds : []
        const res = await defaultClipCall(binding, 'previewAutoBucket', {
          basketId: currentBasket.id,
          itemIds,
          mode: overrides.mode ?? runMode,
          source: overrides.source ?? runSource,
          model: overrides.model ?? runModel,
        })
        const rows = (res.plan || []).map((row) => ({
          ...row,
          selected: row.decision !== 'keep' && !row.unchanged,
          destValue: row.createNew ? '__new__' : row.decision === 'existing' ? row.basketId : '__keep__',
          editNewTitle: row.newTitle || '',
        }))
        setPlanRows(rows)
        setPlanMeta({
          generator: res.generator,
          llmError: res.llmError || '',
          usedRuleCount: res.usedRuleCount || 0,
          usedLlmCount: res.usedLlmCount || 0,
        })
        if (res.llmError) setError(res.llmError)
      } catch (err) {
        setError(err?.message || '计算分桶预览失败')
      } finally {
        setPreviewLoading(false)
      }
    },
    [binding, currentBasket, previewScope, runMode, runSource, runModel, selectedItemIds],
  )

  useEffect(() => {
    if (open && tab === 'smart' && currentBasket?.items?.length && planRows.length === 0 && !previewLoading && !planMeta) {
      void runPreview()
    }
  }, [open, tab, currentBasket?.items?.length])

  async function applyPlan() {
    const chosen = planRows
      .filter((r) => r.selected)
      .map((r) => {
        if (r.destValue === '__keep__') return null
        if (r.destValue === '__new__') {
          const title = String(r.editNewTitle || '').trim()
          if (!title) return null
          return {
            itemId: r.itemId,
            fromBasketId: r.fromBasketId,
            decision: 'new',
            createNew: true,
            newTitle: title,
            method: r.method,
            ruleId: r.ruleId,
            ruleName: r.ruleName,
            confidence: r.confidence,
            reason: r.reason,
            source: r.source,
            model: r.model,
          }
        }
        if (r.destValue === r.fromBasketId) return null
        return {
          itemId: r.itemId,
          fromBasketId: r.fromBasketId,
          decision: 'existing',
          basketId: r.destValue,
          createNew: false,
          method: r.method,
          ruleId: r.ruleId,
          ruleName: r.ruleName,
          confidence: r.confidence,
          reason: r.reason,
          source: r.source,
          model: r.model,
        }
      })
      .filter(Boolean)
    if (!chosen.length) {
      setError('请先勾选至少一条要移动或新建桶的片段')
      return
    }
    setBusy(true)
    setError('')
    try {
      const res = await defaultClipCall(binding, 'applyBucketPlan', { plan: chosen })
      onAppliedSnapshot?.(res)
      const msg =
        res.createdCount > 0
          ? `已分桶移动 ${res.movedCount} 条（新建 ${res.createdCount} 个桶）`
          : `已分桶移动 ${res.movedCount} 条片段`
      onNotify?.(msg, res.undoId ? { id: res.undoId, summary: msg } : null)
      onClose?.()
    } catch (err) {
      setError(err?.message || '应用分桶失败')
    } finally {
      setBusy(false)
    }
  }

  async function saveAutoBucketConfig(autoBucketPatch) {
    setBusy(true)
    setError('')
    try {
      const res = await defaultClipCall(binding, 'config', { autoBucket: autoBucketPatch })
      onAppliedSnapshot?.(res)
      setInfoMsg('自动分桶设置已保存')
      try {
        window.dispatchEvent(new CustomEvent('siling:clip-config-changed', { detail: res.config }))
      } catch {
        // ignore
      }
      await loadModels()
    } catch (err) {
      setError(err?.message || '保存分桶设置失败')
      throw err
    } finally {
      setBusy(false)
    }
  }

  async function testConnection(autoBucketDraft) {
    return defaultClipCall(binding, 'testAutoBucketSource', { autoBucket: autoBucketDraft })
  }

  async function createNamedBasket() {
    if (!newBasketForm?.title?.trim()) {
      setError('请输入新收集篮名称')
      return
    }
    setBusy(true)
    setError('')
    try {
      const res = await defaultClipCall(binding, 'newBasket', {
        archiveCurrent: false,
        force: true,
        title: newBasketForm.title.trim(),
        description: newBasketForm.description || '',
        keywords: parseCsvList(newBasketForm.keywords),
        target: newBasketForm.target || 'notes',
      })
      onAppliedSnapshot?.(res)
      setNewBasketForm(null)
      setInfoMsg(`已新建收集篮「${res.basket?.title || newBasketForm.title.trim()}」`)
    } catch (err) {
      setError(err?.message || '新建收集篮失败')
    } finally {
      setBusy(false)
    }
  }

  async function saveBasketEdit(basketId) {
    setBusy(true)
    setError('')
    try {
      const res = await defaultClipCall(binding, 'updateBasket', {
        basketId,
        title: basketDraft.title,
        description: basketDraft.description,
        keywords: parseCsvList(basketDraft.keywords),
        target: basketDraft.target,
      })
      onAppliedSnapshot?.(res)
      setEditingBasketId('')
      setInfoMsg('已更新收集篮信息')
    } catch (err) {
      setError(err?.message || '更新收集篮失败')
    } finally {
      setBusy(false)
    }
  }

  async function toggleBasketStatus(b) {
    setBusy(true)
    setError('')
    try {
      const next = b.status === 'archived' ? 'active' : 'archived'
      const res = await defaultClipCall(binding, 'updateBasket', { basketId: b.id, status: next })
      onAppliedSnapshot?.(res)
      setInfoMsg(next === 'archived' ? `已归档「${b.title}」` : `已恢复「${b.title}」`)
    } catch (err) {
      setError(err?.message || '更新状态失败')
    } finally {
      setBusy(false)
    }
  }

  async function confirmMerge() {
    if (!mergeSourceId || !mergeTargetId || mergeSourceId === mergeTargetId) return
    setBusy(true)
    setError('')
    try {
      const res = await defaultClipCall(binding, 'mergeBaskets', {
        sourceBasketId: mergeSourceId,
        targetBasketId: mergeTargetId,
        deleteSource: mergeDeleteSource,
      })
      onAppliedSnapshot?.(res)
      setMergeSourceId('')
      const msg = `已合并 ${res.mergedCount} 条片段至「${res.targetTitle}」`
      setInfoMsg(msg)
      onNotify?.(msg, res.undoId ? { id: res.undoId, summary: msg } : null)
    } catch (err) {
      setError(err?.message || '合并收集篮失败')
    } finally {
      setBusy(false)
    }
  }

  async function confirmDeleteBasket(b, moveToId = '') {
    setBusy(true)
    setError('')
    try {
      const res = await defaultClipCall(binding, 'deleteBasket', {
        basketId: b.id,
        moveItemsToBasketId: moveToId,
      })
      onAppliedSnapshot?.(res)
      setDeletingBasketId('')
      setDeleteMoveTargetId('')
      setInfoMsg(
        res.movedCount > 0
          ? `已迁移 ${res.movedCount} 条片段并删除「${res.deletedTitle}」`
          : `已删除「${res.deletedTitle}」`,
      )
    } catch (err) {
      setError(err?.message || '删除收集篮失败')
    } finally {
      setBusy(false)
    }
  }

  async function pruneEmpty() {
    setBusy(true)
    setError('')
    try {
      const res = await defaultClipCall(binding, 'pruneEmptyBaskets')
      onAppliedSnapshot?.(res)
      setInfoMsg(res.removedCount > 0 ? `已清理 ${res.removedCount} 个空归档桶` : '没有可清理的空归档桶')
    } catch (err) {
      setError(err?.message || '清理空归档桶失败')
    } finally {
      setBusy(false)
    }
  }

  async function saveRules() {
    await saveAutoBucketConfig({ rules: rulesDraft })
    setRulesDirty(false)
  }

  function startNewRule() {
    setRuleForm({
      id: '',
      name: '',
      enabled: true,
      matchMode: 'any',
      apps: '',
      domains: '',
      exts: '',
      keywords: '',
      targetBasketId: baskets.find((b) => b.status !== 'archived')?.id || baskets[0]?.id || '',
      newBasketTitle: '',
    })
  }

  function commitRuleForm() {
    if (!ruleForm) return
    const apps = parseCsvList(ruleForm.apps)
    const domains = parseCsvList(ruleForm.domains)
    const exts = parseCsvList(ruleForm.exts)
    const keywords = parseCsvList(ruleForm.keywords)
    if (!apps.length && !domains.length && !exts.length && !keywords.length) {
      setError('请至少填写一个匹配条件（来源 App / 域名 / 文件后缀 / 关键词）')
      return
    }
    if (!ruleForm.targetBasketId && !ruleForm.newBasketTitle.trim()) {
      setError('请选择目标已有桶，或填写自动新建的桶名称')
      return
    }
    const nextRule = {
      id: ruleForm.id || 'clip-rule-' + Math.random().toString(36).slice(2, 10),
      name: ruleForm.name.trim() || keywords[0] || domains[0] || apps[0] || (exts[0] ? `.${exts[0]}` : '分桶规则'),
      enabled: ruleForm.enabled !== false,
      matchMode: ruleForm.matchMode === 'all' ? 'all' : 'any',
      apps,
      domains,
      exts,
      keywords,
      targetBasketId: ruleForm.targetBasketId,
      newBasketTitle: ruleForm.newBasketTitle.trim(),
    }
    setRulesDraft((prev) => {
      const idx = prev.findIndex((r) => r.id === nextRule.id)
      if (idx >= 0) {
        const copy = [...prev]
        copy[idx] = nextRule
        return copy
      }
      return [...prev, nextRule]
    })
    setRuleForm(null)
    setRulesDirty(true)
    setError('')
  }

  function moveRule(idx, delta) {
    const targetIdx = idx + delta
    if (targetIdx < 0 || targetIdx >= rulesDraft.length) return
    setRulesDraft((prev) => {
      const copy = [...prev]
      const [item] = copy.splice(idx, 1)
      copy.splice(targetIdx, 0, item)
      return copy
    })
    setRulesDirty(true)
  }

  const filteredBaskets = useMemo(() => {
    const q = basketQuery.trim().toLowerCase()
    return baskets.filter((b) => {
      if (basketFilter === 'active' && b.status === 'archived') return false
      if (basketFilter === 'archived' && b.status !== 'archived') return false
      if (!q) return true
      return (
        String(b.title || '').toLowerCase().includes(q) ||
        String(b.description || '').toLowerCase().includes(q) ||
        (b.keywords || []).some((k) => k.toLowerCase().includes(q))
      )
    })
  }, [baskets, basketFilter, basketQuery])

  const emptyArchivedCount = useMemo(
    () =>
      baskets.filter(
        (b) => b.id !== data?.activeBasketId && b.status === 'archived' && b.count === 0 && !b.hasProposal && !b.savedCount,
      ).length,
    [baskets, data?.activeBasketId],
  )

  const actionableSelectedCount = useMemo(
    () =>
      planRows.filter((r) => {
        if (!r.selected) return false
        if (r.destValue === '__keep__' || r.destValue === r.fromBasketId) return false
        if (r.destValue === '__new__') return Boolean(String(r.editNewTitle || '').trim())
        return true
      }).length,
    [planRows],
  )

  const newBucketCount = useMemo(() => {
    const titles = new Set(
      planRows
        .filter((r) => r.selected && r.destValue === '__new__' && String(r.editNewTitle || '').trim())
        .map((r) => r.editNewTitle.trim().toLowerCase()),
    )
    return titles.size
  }, [planRows])

  const sourceModels = useMemo(() => {
    const src = (modelSources || []).find((s) => s.id === runSource)
    if (!src) return []
    if (runSource === 'dsh') return src.models || []
    if (runSource === 'agent-hub') {
      const p =
        (src.providers || []).find((x) => x.id === autoBucketCfg?.hubProviderId) ||
        (src.providers || []).find((x) => x.available) ||
        src.providers?.[0]
      return p?.models || []
    }
    return src.models || []
  }, [modelSources, runSource])

  if (!open) return null

  const modal = (
    <div
      className="qc-bucket-backdrop"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose?.()
      }}
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        className="qc-bucket-modal"
        role="dialog"
        aria-modal="true"
        aria-label="随手剪藏分桶工具"
        data-clip-bucket-modal=""
      >
        <header className="qc-bucket-modal-head">
          <div className="qc-bucket-modal-title">
            <strong>分桶工具</strong>
            <span className="qc-bucket-subtitle">
              自动化分桶 · 模型来源配置 · 收集篮管理
            </span>
          </div>
          <button type="button" className="qc-move-close" aria-label="关闭分桶工具" onClick={onClose}>
            ✕
          </button>
        </header>

        <LibraryStripTabs
          className="qc-bucket-tabs"
          label="分桶工具分页"
          items={[
            { id: 'smart', label: '✦ 智能分桶', dataAttrs: { 'data-bucket-tab': 'smart' } },
            { id: 'manage', label: '桶管理', count: baskets.length, dataAttrs: { 'data-bucket-tab': 'manage' } },
            { id: 'rules', label: '分桶规则', count: rulesDraft.length, dataAttrs: { 'data-bucket-tab': 'rules' } },
            { id: 'settings', label: '模型与设置', dataAttrs: { 'data-bucket-tab': 'settings' } },
          ]}
          activeId={tab}
          onSelect={(next) => {
            setTab(next)
            setError('')
            setInfoMsg('')
          }}
        />

        {(error || infoMsg) && (
          <div className="qc-bucket-banners">
            {error && (
              <div className="qc-ab-alert is-error" role="alert">
                <span>{error}</span>
                <button type="button" onClick={() => setError('')}>
                  关闭
                </button>
              </div>
            )}
            {!error && infoMsg && (
              <div className="qc-ab-alert is-ok" role="status">
                <span>{infoMsg}</span>
                <button type="button" onClick={() => setInfoMsg('')}>
                  关闭
                </button>
              </div>
            )}
          </div>
        )}

        <div className="qc-bucket-modal-body">
          {tab === 'smart' && (
            <div className="qc-bucket-smart">
              <div className="qc-bucket-smart-bar">
                {selectedItemIds.length > 0 && (
                  <select
                    aria-label="分桶范围"
                    value={previewScope}
                    onChange={(e) => setPreviewScope(e.target.value)}
                  >
                    <option value="all">当前篮全部（{currentBasket?.items?.length || 0} 条）</option>
                    <option value="selected">已勾选（{selectedItemIds.length} 条）</option>
                  </select>
                )}
                <select aria-label="本次分桶策略" value={runMode} onChange={(e) => setRunMode(e.target.value)}>
                  {MODE_OPTIONS.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.label}
                    </option>
                  ))}
                </select>
                {runMode !== 'rules-only' && (
                  <>
                    <select
                      aria-label="本次模型来源"
                      value={runSource}
                      onChange={(e) => {
                        setRunSource(e.target.value)
                        setRunModel('')
                      }}
                    >
                      {SOURCE_OPTIONS.map((o) => (
                        <option key={o.id} value={o.id}>
                          {o.id === 'dsh' ? 'DSH' : o.id === 'openai-compat' ? 'OpenAI / .env' : 'AgentHub'}
                        </option>
                      ))}
                    </select>
                    {sourceModels.length > 0 && (
                      <select aria-label="本次模型" value={runModel} onChange={(e) => setRunModel(e.target.value)}>
                        <option value="">默认模型</option>
                        {sourceModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </>
                )}
                <button
                  type="button"
                  disabled={previewLoading || !currentBasket?.items?.length}
                  onClick={() => runPreview()}
                >
                  {previewLoading ? '计算中…' : '重新计算'}
                </button>
              </div>

              {planMeta && (
                <div className="qc-bucket-summary-strip">
                  <span>
                    待移动 <strong>{actionableSelectedCount}</strong> 条
                  </span>
                  {newBucketCount > 0 && (
                    <span>
                      建议新建 <strong>{newBucketCount}</strong> 个桶
                    </span>
                  )}
                  <span>
                    来源：<code>{planMeta.generator?.source || runSource}</code>
                    {planMeta.generator?.model ? ` / ${planMeta.generator.model}` : ''}
                  </span>
                </div>
              )}

              {!currentBasket?.items?.length ? (
                <div className="qc-bucket-empty">当前收集篮是空的，先剪藏几条内容后再使用智能分桶。</div>
              ) : previewLoading ? (
                <div className="qc-bucket-empty" role="status">
                  正在分析片段内容并计算推荐分桶…
                </div>
              ) : planRows.length === 0 ? (
                <div className="qc-bucket-empty">点击「重新计算」生成分桶建议。</div>
              ) : (
                <div className="qc-bucket-plan-list">
                  {planRows.map((row, idx) => (
                    <div
                      key={row.itemId}
                      className={'qc-bucket-plan-row' + (row.selected ? ' is-selected' : '')}
                    >
                      <input
                        type="checkbox"
                        aria-label={`勾选片段 ${row.label}`}
                        checked={row.selected}
                        onChange={(e) =>
                          setPlanRows((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, selected: e.target.checked } : r)),
                          )
                        }
                      />
                      <div className="qc-bucket-plan-info">
                        <div className="qc-bucket-plan-top">
                          <span className="qc-source-badge">{row.label}</span>
                          <span className={'qc-bucket-method-pill is-' + (row.method || 'rule')}>
                            {formatMethodBadge(row)}
                          </span>
                          <span className="qc-bucket-plan-reason">{row.reason}</span>
                        </div>
                        <p className="qc-bucket-plan-excerpt">{row.excerpt || '（无正文摘要）'}</p>
                      </div>
                      <div className="qc-bucket-plan-dest">
                        <select
                          aria-label={`片段 ${row.label} 的目标桶`}
                          value={row.destValue}
                          onChange={(e) => {
                            const val = e.target.value
                            setPlanRows((prev) =>
                              prev.map((r, i) =>
                                i === idx
                                  ? {
                                      ...r,
                                      destValue: val,
                                      selected: val !== '__keep__' && val !== r.fromBasketId,
                                    }
                                  : r,
                              ),
                            )
                          }}
                        >
                          <option value="__keep__">保留原桶</option>
                          <option value="__new__">＋ 新建桶…</option>
                          {baskets
                            .filter((b) => b.id !== row.fromBasketId)
                            .map((b) => (
                              <option key={b.id} value={b.id}>
                                {basketLabel(b)}（{b.count}）
                              </option>
                            ))}
                        </select>
                        {row.destValue === '__new__' && (
                          <input
                            aria-label="建议新建桶名称"
                            placeholder="输入新桶名称"
                            value={row.editNewTitle}
                            onChange={(e) => {
                              const val = e.target.value
                              setPlanRows((prev) =>
                                prev.map((r, i) => (i === idx ? { ...r, editNewTitle: val } : r)),
                              )
                            }}
                          />
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === 'manage' && (
            <div className="qc-bucket-manage">
              <div className="qc-bucket-manage-bar">
                <input
                  className="qc-bucket-search"
                  aria-label="搜索收集篮"
                  placeholder="搜索桶名、主题说明或关键词…"
                  value={basketQuery}
                  onChange={(e) => setBasketQuery(e.target.value)}
                />
                <select
                  aria-label="筛选收集篮状态"
                  value={basketFilter}
                  onChange={(e) => setBasketFilter(e.target.value)}
                >
                  <option value="all">全部 ({baskets.length})</option>
                  <option value="active">活跃 ({baskets.filter((b) => b.status !== 'archived').length})</option>
                  <option value="archived">归档 ({baskets.filter((b) => b.status === 'archived').length})</option>
                </select>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    setNewBasketForm((cur) =>
                      cur ? null : { title: '', description: '', keywords: '', target: 'notes' },
                    )
                  }
                >
                  {newBasketForm ? '取消新建' : '＋ 新建桶'}
                </button>
                {emptyArchivedCount > 0 && (
                  <button type="button" disabled={busy} onClick={pruneEmpty}>
                    清理空归档 ({emptyArchivedCount})
                  </button>
                )}
              </div>

              {newBasketForm && (
                <div className="qc-bucket-edit-form">
                  <div className="qc-ab-grid">
                    <label className="qc-ab-field">
                      <span>新桶名称</span>
                      <input
                        placeholder="例如：VLA 论文 / 前端工具"
                        value={newBasketForm.title}
                        onChange={(e) => setNewBasketForm((f) => ({ ...f, title: e.target.value }))}
                      />
                    </label>
                    <label className="qc-ab-field">
                      <span>默认落点</span>
                      <select
                        value={newBasketForm.target}
                        onChange={(e) => setNewBasketForm((f) => ({ ...f, target: e.target.value }))}
                      >
                        {TARGET_OPTIONS.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <label className="qc-ab-field">
                    <span>主题说明（可选，提升 AI 分桶准确率）</span>
                    <input
                      placeholder="描述这个桶主要收集哪类内容"
                      value={newBasketForm.description}
                      onChange={(e) => setNewBasketForm((f) => ({ ...f, description: e.target.value }))}
                    />
                  </label>
                  <label className="qc-ab-field">
                    <span>关键词（逗号分隔）</span>
                    <input
                      placeholder="例如：VLA, OpenVLA, RT-2"
                      value={newBasketForm.keywords}
                      onChange={(e) => setNewBasketForm((f) => ({ ...f, keywords: e.target.value }))}
                    />
                  </label>
                  <div className="qc-edit-bar">
                    <button
                      type="button"
                      className="lw-primary"
                      disabled={busy || !newBasketForm.title.trim()}
                      onClick={createNamedBasket}
                    >
                      创建收集篮
                    </button>
                    <button type="button" onClick={() => setNewBasketForm(null)}>
                      取消
                    </button>
                  </div>
                </div>
              )}

              <div className="qc-bucket-manage-list">
                {filteredBaskets.map((b) => {
                  const isEditing = editingBasketId === b.id
                  const isMerging = mergeSourceId === b.id
                  const isDeleting = deletingBasketId === b.id
                  const otherBaskets = baskets.filter((x) => x.id !== b.id)

                  return (
                    <div
                      key={b.id}
                      className={'qc-bucket-manage-row' + (b.id === data?.activeBasketId ? ' is-active' : '')}
                    >
                      {isEditing ? (
                        <div className="qc-bucket-edit-form">
                          <div className="qc-ab-grid">
                            <label className="qc-ab-field">
                              <span>桶名称</span>
                              <input
                                value={basketDraft.title}
                                onChange={(e) => setBasketDraft((d) => ({ ...d, title: e.target.value }))}
                              />
                            </label>
                            <label className="qc-ab-field">
                              <span>默认落点</span>
                              <select
                                value={basketDraft.target}
                                onChange={(e) => setBasketDraft((d) => ({ ...d, target: e.target.value }))}
                              >
                                {TARGET_OPTIONS.map((t) => (
                                  <option key={t.id} value={t.id}>
                                    {t.label}
                                  </option>
                                ))}
                              </select>
                            </label>
                          </div>
                          <label className="qc-ab-field">
                            <span>主题说明（用于提升 AI 分桶准确度）</span>
                            <input
                              placeholder="例如：收集 VLA 架构、动作分词、机器人策略训练相关的论文与讨论"
                              value={basketDraft.description}
                              onChange={(e) => setBasketDraft((d) => ({ ...d, description: e.target.value }))}
                            />
                          </label>
                          <label className="qc-ab-field">
                            <span>关键词（逗号分隔）</span>
                            <input
                              placeholder="例如：VLA, OpenVLA, RT-2, 具身"
                              value={basketDraft.keywords}
                              onChange={(e) => setBasketDraft((d) => ({ ...d, keywords: e.target.value }))}
                            />
                          </label>
                          <div className="qc-edit-bar">
                            <button
                              type="button"
                              className="lw-primary"
                              disabled={busy}
                              onClick={() => saveBasketEdit(b.id)}
                            >
                              保存
                            </button>
                            <button type="button" onClick={() => setEditingBasketId('')}>
                              取消
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="qc-bucket-manage-info">
                            <div className="qc-bucket-manage-top">
                              <strong>{b.title}</strong>
                              <span className="qc-count-pill">{b.count}</span>
                              {b.id === data?.activeBasketId && <span className="qc-bucket-tag is-accent">当前</span>}
                              {b.status === 'archived' && <span className="qc-bucket-tag">已归档</span>}
                            </div>
                            {(b.description || b.keywords?.length > 0) && (
                              <p className="qc-bucket-manage-meta">
                                {b.description}
                                {b.description && b.keywords?.length ? ' · ' : ''}
                                {b.keywords?.length ? `关键词：${b.keywords.join(' / ')}` : ''}
                              </p>
                            )}
                          </div>
                          <div className="qc-bucket-manage-actions">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setEditingBasketId(b.id)
                                setMergeSourceId('')
                                setDeletingBasketId('')
                                setBasketDraft({
                                  title: b.title || '',
                                  description: b.description || '',
                                  keywords: (b.keywords || []).join(', '),
                                  target: b.target || 'notes',
                                })
                              }}
                            >
                              编辑
                            </button>
                            {otherBaskets.length > 0 && (
                              <button
                                type="button"
                                disabled={busy || b.count === 0}
                                onClick={() => {
                                  setMergeSourceId(isMerging ? '' : b.id)
                                  setMergeTargetId(otherBaskets[0]?.id || '')
                                  setMergeDeleteSource(false)
                                  setDeletingBasketId('')
                                }}
                              >
                                合并
                              </button>
                            )}
                            <button type="button" disabled={busy} onClick={() => toggleBasketStatus(b)}>
                              {b.status === 'archived' ? '恢复' : '归档'}
                            </button>
                            <button
                              type="button"
                              className="qc-danger-btn"
                              disabled={busy || baskets.length <= 1}
                              onClick={() => {
                                if (b.count === 0) {
                                  void confirmDeleteBasket(b)
                                } else {
                                  setDeletingBasketId(isDeleting ? '' : b.id)
                                  setDeleteMoveTargetId(otherBaskets[0]?.id || '')
                                  setMergeSourceId('')
                                }
                              }}
                            >
                              删除
                            </button>
                          </div>
                        </>
                      )}

                      {isMerging && otherBaskets.length > 0 && (
                        <div className="qc-bucket-inline-drawer">
                          <span>将 {b.count} 条片段合并到：</span>
                          <select value={mergeTargetId} onChange={(e) => setMergeTargetId(e.target.value)}>
                            {otherBaskets.map((t) => (
                              <option key={t.id} value={t.id}>
                                {basketLabel(t)}（{t.count}）
                              </option>
                            ))}
                          </select>
                          <label className="qc-bucket-check">
                            <input
                              type="checkbox"
                              checked={mergeDeleteSource}
                              onChange={(e) => setMergeDeleteSource(e.target.checked)}
                            />
                            <span>合并后删除源桶</span>
                          </label>
                          <button type="button" className="lw-primary" disabled={busy} onClick={confirmMerge}>
                            确认合并
                          </button>
                          <button type="button" onClick={() => setMergeSourceId('')}>
                            取消
                          </button>
                        </div>
                      )}

                      {isDeleting && (
                        <div className="qc-bucket-inline-drawer is-danger">
                          <span>此桶含 {b.count} 条片段：</span>
                          {otherBaskets.length > 0 && (
                            <>
                              <select
                                value={deleteMoveTargetId}
                                onChange={(e) => setDeleteMoveTargetId(e.target.value)}
                              >
                                {otherBaskets.map((t) => (
                                  <option key={t.id} value={t.id}>
                                    {basketLabel(t)}（{t.count}）
                                  </option>
                                ))}
                              </select>
                              <button
                                type="button"
                                className="lw-primary"
                                disabled={busy || !deleteMoveTargetId}
                                onClick={() => confirmDeleteBasket(b, deleteMoveTargetId)}
                              >
                                迁移并删除
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="qc-danger-btn"
                            disabled={busy}
                            onClick={() => confirmDeleteBasket(b, '')}
                          >
                            直接删除
                          </button>
                          <button type="button" onClick={() => setDeletingBasketId('')}>
                            取消
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })}
                {filteredBaskets.length === 0 && <div className="qc-bucket-empty">没有符合条件的收集篮。</div>}
              </div>
            </div>
          )}

          {tab === 'rules' && (
            <div className="qc-bucket-rules">
              <div className="qc-bucket-rules-head">
                <p>规则按从上到下顺序匹配，首条命中立即分桶（零延迟、不消耗模型 Token）。</p>
                <div className="qc-toolbar-group">
                  <button type="button" disabled={busy} onClick={startNewRule}>
                    ＋ 新建规则
                  </button>
                  <button type="button" className="lw-primary" disabled={busy || !rulesDirty} onClick={saveRules}>
                    {rulesDirty ? '保存规则*' : '已保存'}
                  </button>
                </div>
              </div>

              {ruleForm && (
                <div className="qc-bucket-rule-form">
                  <div className="qc-ab-grid">
                    <label className="qc-ab-field">
                      <span>规则名称</span>
                      <input
                        placeholder="例如：arXiv 论文自动归桶"
                        value={ruleForm.name}
                        onChange={(e) => setRuleForm((f) => ({ ...f, name: e.target.value }))}
                      />
                    </label>
                    <label className="qc-ab-field">
                      <span>条件关系</span>
                      <select
                        value={ruleForm.matchMode}
                        onChange={(e) => setRuleForm((f) => ({ ...f, matchMode: e.target.value }))}
                      >
                        <option value="any">满足任一条件即可</option>
                        <option value="all">需满足全部已填条件</option>
                      </select>
                    </label>
                  </div>
                  <div className="qc-ab-grid">
                    <label className="qc-ab-field">
                      <span>来源 App（逗号分隔）</span>
                      <input
                        placeholder="如：ChatGPT, Codex, Antigravity"
                        value={ruleForm.apps}
                        onChange={(e) => setRuleForm((f) => ({ ...f, apps: e.target.value }))}
                      />
                    </label>
                    <label className="qc-ab-field">
                      <span>域名 / URL（逗号分隔）</span>
                      <input
                        placeholder="如：arxiv.org, github.com"
                        value={ruleForm.domains}
                        onChange={(e) => setRuleForm((f) => ({ ...f, domains: e.target.value }))}
                      />
                    </label>
                    <label className="qc-ab-field">
                      <span>文件后缀（逗号分隔）</span>
                      <input
                        placeholder="如：pdf, docx, swift"
                        value={ruleForm.exts}
                        onChange={(e) => setRuleForm((f) => ({ ...f, exts: e.target.value }))}
                      />
                    </label>
                    <label className="qc-ab-field">
                      <span>正文 / 标题关键词（逗号分隔）</span>
                      <input
                        placeholder="如：VLA, reward shaping, 会议"
                        value={ruleForm.keywords}
                        onChange={(e) => setRuleForm((f) => ({ ...f, keywords: e.target.value }))}
                      />
                    </label>
                  </div>
                  <div className="qc-ab-grid">
                    <label className="qc-ab-field">
                      <span>归入已有桶</span>
                      <select
                        value={ruleForm.targetBasketId}
                        onChange={(e) => setRuleForm((f) => ({ ...f, targetBasketId: e.target.value }))}
                      >
                        <option value="">（不指定，按下方名称建桶）</option>
                        {baskets.map((b) => (
                          <option key={b.id} value={b.id}>
                            {basketLabel(b)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="qc-ab-field">
                      <span>或自动新建桶名</span>
                      <input
                        placeholder="目标桶不存在时创建，例如：论文摘录"
                        value={ruleForm.newBasketTitle}
                        onChange={(e) => setRuleForm((f) => ({ ...f, newBasketTitle: e.target.value }))}
                      />
                    </label>
                  </div>
                  <div className="qc-edit-bar">
                    <button type="button" className="lw-primary" onClick={commitRuleForm}>
                      确认规则
                    </button>
                    <button type="button" onClick={() => setRuleForm(null)}>
                      取消
                    </button>
                  </div>
                </div>
              )}

              <div className="qc-bucket-rules-list">
                {rulesDraft.length === 0 ? (
                  <div className="qc-bucket-empty">
                    还没有分桶规则。例如可将 <code>arxiv.org</code> 或 <code>.pdf</code> 自动路由到「论文摘录」桶，其余交由 AI 兜底。
                  </div>
                ) : (
                  rulesDraft.map((rule, idx) => {
                    const targetObj = rule.targetBasketId ? baskets.find((b) => b.id === rule.targetBasketId) : null
                    const targetLabel = targetObj
                      ? targetObj.title
                      : rule.newBasketTitle
                        ? `新建「${rule.newBasketTitle}」`
                        : '未指定桶'
                    return (
                      <div key={rule.id} className={'qc-bucket-rule-row' + (rule.enabled === false ? ' is-disabled' : '')}>
                        <div className="qc-bucket-rule-main">
                          <div className="qc-bucket-rule-top">
                            <input
                              type="checkbox"
                              aria-label={`启用规则 ${rule.name}`}
                              checked={rule.enabled !== false}
                              onChange={(e) => {
                                const checked = e.target.checked
                                setRulesDraft((prev) =>
                                  prev.map((r, i) => (i === idx ? { ...r, enabled: checked } : r)),
                                )
                                setRulesDirty(true)
                              }}
                            />
                            <strong>{rule.name}</strong>
                            <span className="qc-bucket-rule-arrow">→ {targetLabel}</span>
                          </div>
                          <div className="qc-bucket-rule-chips">
                            <span className="qc-feature-tag">{rule.matchMode === 'all' ? '全部匹配' : '任一匹配'}</span>
                            {rule.apps?.map((a) => (
                              <span key={'a-' + a} className="qc-feature-tag">
                                App: {a}
                              </span>
                            ))}
                            {rule.domains?.map((d) => (
                              <span key={'d-' + d} className="qc-feature-tag">
                                域名: {d}
                              </span>
                            ))}
                            {rule.exts?.map((x) => (
                              <span key={'e-' + x} className="qc-feature-tag">
                                .{x}
                              </span>
                            ))}
                            {rule.keywords?.map((k) => (
                              <span key={'k-' + k} className="qc-feature-tag">
                                词: {k}
                              </span>
                            ))}
                          </div>
                        </div>
                        <div className="qc-bucket-manage-actions">
                          <button type="button" disabled={idx === 0} aria-label="上移规则" onClick={() => moveRule(idx, -1)}>
                            ↑
                          </button>
                          <button
                            type="button"
                            disabled={idx === rulesDraft.length - 1}
                            aria-label="下移规则"
                            onClick={() => moveRule(idx, 1)}
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setRuleForm({
                                id: rule.id,
                                name: rule.name || '',
                                enabled: rule.enabled !== false,
                                matchMode: rule.matchMode || 'any',
                                apps: (rule.apps || []).join(', '),
                                domains: (rule.domains || []).join(', '),
                                exts: (rule.exts || []).join(', '),
                                keywords: (rule.keywords || []).join(', '),
                                targetBasketId: rule.targetBasketId || '',
                                newBasketTitle: rule.newBasketTitle || '',
                              })
                            }
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="qc-danger-btn"
                            onClick={() => {
                              setRulesDraft((prev) => prev.filter((_, i) => i !== idx))
                              setRulesDirty(true)
                            }}
                          >
                            删除
                          </button>
                        </div>
                      </div>
                    )
                  })
                )}
              </div>
            </div>
          )}

          {tab === 'settings' && (
            <ClipAutoBucketSettingsSection
              autoBucket={autoBucketCfg}
              modelSources={modelSources}
              modelsLoading={modelsLoading}
              saving={busy}
              onLoadModels={loadModels}
              onSaveAutoBucket={saveAutoBucketConfig}
              onTestConnection={testConnection}
            />
          )}
        </div>

        <footer className="qc-bucket-modal-foot">
          {tab === 'smart' ? (
            <>
              <button
                type="button"
                className="lw-primary"
                disabled={busy || previewLoading || actionableSelectedCount === 0}
                onClick={applyPlan}
              >
                {busy ? '正在应用…' : `应用分桶（${actionableSelectedCount} 条）`}
              </button>
              <button type="button" onClick={onClose}>
                取消
              </button>
            </>
          ) : (
            <button type="button" onClick={onClose}>
              完成
            </button>
          )}
        </footer>
      </div>
    </div>
  )

  return typeof document !== 'undefined' && document.body ? createPortal(modal, document.body) : modal
}
