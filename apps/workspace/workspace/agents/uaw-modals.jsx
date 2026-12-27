/**
 * Modals for Unified Agent Workspace:
 * 1. HandoffModal — Explicit Cross-Agent Session Migration (clearly distinct from switching active agent)
 * 2. TargetsModal — Remote Server CLI Manager (OpenSSH & Codex WebSocket endpoints with live probe)
 */

import React, { useEffect, useState } from 'react'
import { uawRpc } from './uaw-api.mjs'
import { ChevronRightIcon, CloseIcon } from './uaw-icons.jsx'

export function HandoffModal({
  open,
  sourceSession,
  initialTargetProviderId = '',
  providers = [],
  targets = [],
  onClose,
  onCompleted,
}) {
  const runnableProviders = providers.filter((p) => !p.capabilities?.readOnly && p.id !== 'chatgpt-web')
  const targetChoices = runnableProviders.length ? runnableProviders : providers
  const otherProviders = targetChoices.filter((p) => p.id !== sourceSession?.providerId)
  const [targetProviderId, setTargetProviderId] = useState('')
  const effectiveTargetProviderId = targetProviderId || otherProviders[0]?.id || targetChoices[0]?.id || ''
  const [targetTargetId, setTargetTargetId] = useState(sourceSession?.targetId || 'local')
  const [targetCwd, setTargetCwd] = useState(sourceSession?.cwd || '')
  const [mode, setMode] = useState('full_recent')
  const [recentTurns, setRecentTurns] = useState(6)
  const [customNote, setCustomNote] = useState('')
  const [autoSend, setAutoSend] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open || !sourceSession) return
    const preferred =
      (initialTargetProviderId && targetChoices.find((p) => p.id === initialTargetProviderId)) ||
      targetChoices.find((p) => p.id !== sourceSession.providerId) ||
      targetChoices[0]
    setTargetProviderId(preferred?.id || '')
    setTargetTargetId(sourceSession.targetId || 'local')
    setTargetCwd(sourceSession.cwd || '')
    setMode('full_recent')
    setCustomNote('')
    setAutoSend(false)
    setError('')
  }, [open, sourceSession, initialTargetProviderId, providers])

  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open || !sourceSession) return null

  const sourceProvider = providers.find((p) => p.id === sourceSession.providerId)

  const handleSubmit = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const res = await uawRpc('handoff.create', {
        sourceSessionKey: sourceSession.sessionKey,
        targetProviderId: effectiveTargetProviderId,
        targetTargetId,
        targetCwd,
        mode,
        recentTurns,
        customNote,
        autoSend,
      })
      onCompleted?.(res)
      onClose?.()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="uaw-modal-backdrop" onClick={onClose}>
      <div className="uaw-modal" role="dialog" aria-modal="true" aria-label="跨 Agent 迁移会话" onClick={(e) => e.stopPropagation()}>
        <header className="uaw-modal-head">
          <div>
            <h3>跨 Agent 迁移会话（Session Handoff）</h3>
            <p className="uaw-muted">
              与「切换默认 Agent 新建会话」不同：迁移会保留原会话在 {sourceProvider?.name || sourceSession.providerId} 中不被修改，并在目标 Agent 中创建带上下文交接链路的新会话。
            </p>
          </div>
          <button type="button" className="uaw-ghost-icon" aria-label="关闭" onClick={onClose}>
            <CloseIcon size={15} />
          </button>
        </header>

        <form className="uaw-modal-body" onSubmit={handleSubmit}>
          <div className="uaw-handoff-pair">
            <div className="uaw-handoff-box">
              <small>源会话（保留不变）</small>
              <strong>{sourceProvider?.name || sourceSession.providerId}</strong>
              <span>{sourceSession.title}</span>
            </div>
            <div className="uaw-handoff-arrow" aria-hidden="true">
              <ChevronRightIcon size={18} />
            </div>
            <div className="uaw-handoff-box">
              <small>目标 Agent（新建交接会话）</small>
              <select
                className="uaw-input"
                value={effectiveTargetProviderId}
                onChange={(e) => setTargetProviderId(e.target.value)}
              >
                {targetChoices.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} {p.id === sourceSession.providerId ? '(同产品新会话)' : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="uaw-form-grid">
            <label className="uaw-field">
              <span>目标主机</span>
              <select className="uaw-input" value={targetTargetId} onChange={(e) => setTargetTargetId(e.target.value)}>
                {targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.kind === 'local' ? t.name : `${t.name} (${t.kind})`}
                  </option>
                ))}
              </select>
            </label>

            <label className="uaw-field">
              <span>工作目录</span>
              <input
                className="uaw-input"
                placeholder="可选工作目录（留空为无工作区）"
                value={targetCwd}
                onChange={(e) => setTargetCwd(e.target.value)}
              />
            </label>
          </div>

          <div className="uaw-form-grid">
            <label className="uaw-field">
              <span>上下文交接策略</span>
              <select className="uaw-input" value={mode} onChange={(e) => setMode(e.target.value)}>
                <option value="full_recent">最近 N 轮完整对话 + 改动文件清单 + Git 状态</option>
                <option value="summary_brief">精炼任务要点摘要 + 改动文件清单</option>
              </select>
            </label>
            <label className="uaw-field">
              <span>携带最近轮数</span>
              <input
                type="number"
                min={1}
                max={20}
                className="uaw-input"
                value={recentTurns}
                onChange={(e) => setRecentTurns(Number(e.target.value) || 6)}
              />
            </label>
          </div>

          <label className="uaw-field">
            <span>补充交接指令（可选）</span>
            <textarea
              className="uaw-input"
              rows={3}
              placeholder="例如：请基于上述讨论继续实现前端单测，不要修改已完成的后端接口。"
              value={customNote}
              onChange={(e) => setCustomNote(e.target.value)}
            />
          </label>

          <label className="uaw-checkbox">
            <input type="checkbox" checked={autoSend} onChange={(e) => setAutoSend(e.target.checked)} />
            <span>创建后立即发送交接上下文（取消勾选则填入目标输入框，便于先审阅修改）</span>
          </label>

          {error && <div className="uaw-notice is-error">{error}</div>}

          <footer className="uaw-modal-foot">
            <button type="button" className="uaw-btn uaw-btn-secondary" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="uaw-btn uaw-btn-primary" disabled={busy || !effectiveTargetProviderId}>
              {busy ? '正在建立交接会话…' : autoSend ? '创建并立即发送' : '创建并审阅交接内容'}
            </button>
          </footer>
        </form>
      </div>
    </div>
  )
}

const EMPTY_TARGET = {
  id: '',
  name: '',
  kind: 'ssh',
  host: '',
  user: '',
  port: '',
  identityFile: '',
  remoteCwd: '',
  codexBin: '',
  agyBin: '',
  agyAppDataDir: '',
  wsUrl: '',
  wsTokenEnv: '',
}

function slugifyTargetId(raw = '') {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 38)
}

export function TargetsManagerPanel({
  targets = [],
  targetRuntimes = {},
  active = true,
  onSaved,
  onSyncTarget,
}) {
  const [draft, setDraft] = useState(EMPTY_TARGET)
  const [idTouched, setIdTouched] = useState(false)
  const [sshHosts, setSshHosts] = useState([])
  const [testing, setTesting] = useState(false)
  const [syncingId, setSyncingId] = useState('')
  const [probeResult, setProbeResult] = useState(null)
  const [syncNotice, setSyncNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (active) {
      setProbeResult(null)
      setSyncNotice('')
      setError('')
      uawRpc('targets.sshConfigHosts')
        .then((res) => setSshHosts(Array.isArray(res?.hosts) ? res.hosts : []))
        .catch(() => setSshHosts([]))
    }
  }, [active])

  const runProbe = async (targetObj) => {
    setTesting(true)
    setProbeResult(null)
    setSyncNotice('')
    setError('')
    try {
      const res = await uawRpc('targets.test', { target: targetObj })
      setProbeResult(res)
    } catch (err) {
      setError(err.message)
    } finally {
      setTesting(false)
    }
  }

  const runSync = async (targetId) => {
    if (!targetId || syncingId) return
    setSyncingId(targetId)
    setError('')
    setSyncNotice('')
    try {
      const res = onSyncTarget
        ? await onSyncTarget(targetId)
        : await uawRpc('targets.sync', { targetId, force: true })
      const count = Array.isArray(res?.targetSessions) ? res.targetSessions.length : 0
      const agyStatus = res?.runtimes?.antigravity?.status
      const agyHint = agyStatus?.error || (agyStatus?.sharedDirNeedsAuth ? agyStatus?.detail : '')
      const warningText = Array.isArray(res?.warnings)
        ? res.warnings.map((w) => w?.error).filter(Boolean).join('；')
        : ''
      setSyncNotice(
        agyHint
          ? `已同步「${targetId}」远端 CLI（发现 ${count} 条会话）。${agyHint}`
          : warningText
            ? `已同步「${targetId}」远端 CLI（发现 ${count} 条会话；告警：${warningText}）`
            : `已同步「${targetId}」远端 CLI（发现 ${count} 条会话）`,
      )
    } catch (err) {
      setError(err.message)
    } finally {
      setSyncingId('')
    }
  }

  const handleSave = async (e) => {
    e.preventDefault()
    setSaving(true)
    setError('')
    setSyncNotice('')
    try {
      const payload = {
        ...draft,
        id: draft.id.trim() || slugifyTargetId(draft.name || draft.host || 'remote'),
      }
      const savedRes = await uawRpc('targets.save', { target: payload })
      setDraft(EMPTY_TARGET)
      setIdTouched(false)
      setProbeResult(null)
      await onSaved?.(savedRes?.target || payload)
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (id) => {
    setError('')
    try {
      await uawRpc('targets.delete', { targetId: id })
      await onSaved?.()
    } catch (err) {
      setError(err.message)
    }
  }

  const applySshHostPreset = (entry) => {
    const slug = slugifyTargetId(entry.alias || entry.hostName)
    setIdTouched(false)
    setDraft((prev) => ({
      ...EMPTY_TARGET,
      ...prev,
      kind: 'ssh',
      id: slug,
      name: entry.alias,
      host: entry.alias,
      user: entry.user || '',
      port: entry.port || '',
      identityFile: entry.identityFile || '',
    }))
    setProbeResult(null)
    setError('')
  }

  return (
    <div className="uaw-targets-grid uaw-targets-inline" data-remote-targets-manager="">
      <div className="uaw-targets-list">
        <h4>已配置目标 ({targets.length})</h4>
        {targets.map((t) => {
          const rt = targetRuntimes?.[t.id] || {}
          const codexState = rt.codex?.status?.state
          const agyStatus = rt.antigravity?.status
          const agyState = agyStatus?.state
          const agyDirLabel = agyStatus?.appDataDir || t.agyAppDataDir || ''
          const agyHint = agyStatus?.error || (agyStatus?.sharedDirNeedsAuth ? agyStatus?.detail : '')
          return (
            <div key={t.id} className="uaw-target-card">
              <div>
                <strong>{t.name}</strong>
                <span className="uaw-tag">{t.kind}</span>
                <div className="uaw-muted">
                  {t.kind === 'local'
                    ? '本机原生进程'
                    : t.kind === 'ssh'
                      ? `${t.user ? `${t.user}@` : ''}${t.host}${t.remoteCwd ? ` · ${t.remoteCwd}` : ''}${t.agyAppDataDir ? ` · agy:${t.agyAppDataDir}` : ''}`
                      : t.wsUrl}
                </div>
                {!t.builtin && (codexState || agyState) && (
                  <div className="uaw-target-cli-pills">
                    {codexState && (
                      <span className={'uaw-ws-badge ' + (codexState === 'ready' ? 'is-git' : 'is-muted')}>
                        Codex: {codexState === 'ready' ? '在线' : codexState === 'auth_required' ? '需登录' : '未就绪'}
                      </span>
                    )}
                    {agyState && (
                      <span
                        className={
                          'uaw-ws-badge ' +
                          (agyState === 'auth_required' || agyStatus?.sharedDirNeedsAuth
                            ? 'is-warn'
                            : agyState === 'ready'
                              ? 'is-git'
                              : 'is-muted')
                        }
                      >
                        Antigravity{agyDirLabel ? ` (${agyDirLabel})` : ''}:{' '}
                        {agyState === 'ready'
                          ? agyStatus?.sharedDirNeedsAuth
                            ? '在线·IDE会话需登录'
                            : '在线'
                          : agyState === 'auth_required'
                            ? '需登录'
                            : '未就绪'}
                      </span>
                    )}
                  </div>
                )}
                {!t.builtin && agyHint && (
                  <div
                    className={'uaw-notice ' + (agyState === 'auth_required' ? 'is-error' : 'is-info')}
                    style={{ marginTop: 6, fontSize: 12, padding: '6px 10px' }}
                  >
                    {agyHint}
                  </div>
                )}
              </div>
              {!t.builtin && (
                <div className="uaw-target-card-acts">
                  <button
                    type="button"
                    className="uaw-mini-btn"
                    disabled={syncingId === t.id}
                    onClick={() => void runSync(t.id)}
                  >
                    {syncingId === t.id ? '同步中…' : '同步会话'}
                  </button>
                  <button
                    type="button"
                    className="uaw-mini-btn"
                    onClick={() => {
                      setIdTouched(true)
                      setDraft({ ...EMPTY_TARGET, ...t, port: t.port || '' })
                    }}
                  >
                    编辑
                  </button>
                  <button type="button" className="uaw-mini-btn" onClick={() => void runProbe(t)}>
                    探测
                  </button>
                  <button type="button" className="uaw-mini-btn is-danger" onClick={() => void handleDelete(t.id)}>
                    删除
                  </button>
                </div>
              )}
            </div>
          )
        })}
        {syncNotice && <div className="uaw-notice is-ok">{syncNotice}</div>}
      </div>

      <form className="uaw-target-form" onSubmit={handleSave}>
        <h4>新增 / 编辑远程目标</h4>
        {draft.kind === 'ssh' && sshHosts.length > 0 && (
          <div className="uaw-ssh-presets">
            <span className="uaw-ssh-presets-label">从 ~/.ssh/config 快速填入：</span>
            <div className="uaw-ssh-presets-list">
              {sshHosts.slice(0, 10).map((h) => (
                <button
                  key={h.alias}
                  type="button"
                  className={'uaw-ssh-preset-chip' + (draft.host === h.alias ? ' is-active' : '')}
                  title={`${h.user ? `${h.user}@` : ''}${h.hostName || h.alias}${h.port ? `:${h.port}` : ''}`}
                  onClick={() => applySshHostPreset(h)}
                >
                  {h.alias}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="uaw-form-grid">
          <label className="uaw-field">
            <span>目标 ID</span>
            <input
              className="uaw-input"
              required
              placeholder="例如 gpu-box"
              value={draft.id}
              onChange={(e) => {
                setIdTouched(true)
                setDraft((d) => ({ ...d, id: e.target.value }))
              }}
            />
          </label>
          <label className="uaw-field">
            <span>显示名称</span>
            <input
              className="uaw-input"
              placeholder="例如 Lab GPU 4090"
              value={draft.name}
              onChange={(e) => {
                const val = e.target.value
                setDraft((d) => ({
                  ...d,
                  name: val,
                  ...(!idTouched && !d.host ? { id: slugifyTargetId(val) } : {}),
                }))
              }}
            />
          </label>
        </div>

        <label className="uaw-field">
          <span>传输类型</span>
          <select
            className="uaw-input"
            value={draft.kind}
            onChange={(e) => setDraft((d) => ({ ...d, kind: e.target.value }))}
          >
            <option value="ssh">OpenSSH 通道 (支持 Codex + Antigravity)</option>
            <option value="ws">Codex 原生 WebSocket (`codex app-server --listen ws://...`)</option>
          </select>
        </label>

        {draft.kind === 'ssh' ? (
          <>
            <div className="uaw-form-grid">
              <label className="uaw-field">
                <span>SSH 主机或别名</span>
                <input
                  className="uaw-input"
                  required
                  placeholder="~/.ssh/config 别名或 IP"
                  value={draft.host}
                  onChange={(e) => {
                    const val = e.target.value
                    setDraft((d) => ({
                      ...d,
                      host: val,
                      ...(!idTouched ? { id: slugifyTargetId(val) } : {}),
                      ...(!d.name ? { name: val } : {}),
                    }))
                  }}
                />
              </label>
              <label className="uaw-field">
                <span>用户名（可选）</span>
                <input
                  className="uaw-input"
                  placeholder="省略则读 ssh config"
                  value={draft.user}
                  onChange={(e) => setDraft((d) => ({ ...d, user: e.target.value }))}
                />
              </label>
            </div>
            <div className="uaw-form-grid">
              <label className="uaw-field">
                <span>远端默认工作目录</span>
                <input
                  className="uaw-input"
                  placeholder="/home/user/project"
                  value={draft.remoteCwd}
                  onChange={(e) => setDraft((d) => ({ ...d, remoteCwd: e.target.value }))}
                />
              </label>
              <label className="uaw-field">
                <span>端口（可选）</span>
                <input
                  className="uaw-input"
                  placeholder="22"
                  value={draft.port}
                  onChange={(e) => setDraft((d) => ({ ...d, port: e.target.value }))}
                />
              </label>
            </div>
            <div className="uaw-form-grid">
              <label className="uaw-field">
                <span>远端 codex 路径（可选）</span>
                <input
                  className="uaw-input"
                  placeholder="默认 PATH 中 codex"
                  value={draft.codexBin}
                  onChange={(e) => setDraft((d) => ({ ...d, codexBin: e.target.value }))}
                />
              </label>
              <label className="uaw-field">
                <span>远端 agy 路径（可选）</span>
                <input
                  className="uaw-input"
                  placeholder="默认 ~/.local/bin/agy"
                  value={draft.agyBin}
                  onChange={(e) => setDraft((d) => ({ ...d, agyBin: e.target.value }))}
                />
              </label>
            </div>
            <label className="uaw-field">
              <span>Antigravity 数据目录（--app-data-dir）</span>
              <select
                className="uaw-input"
                value={draft.agyAppDataDir || ''}
                onChange={(e) => setDraft((d) => ({ ...d, agyAppDataDir: e.target.value }))}
              >
                <option value="">自动探测（已登录 antigravity 时同步 IDE/Hub 会话，否则回退 antigravity-cli）</option>
                <option value="antigravity">antigravity（与远端 Antigravity IDE / Hub 共用会话）</option>
                <option value="antigravity-cli">antigravity-cli（仅远端 CLI 独立会话）</option>
                {draft.agyAppDataDir &&
                  draft.agyAppDataDir !== 'antigravity' &&
                  draft.agyAppDataDir !== 'antigravity-cli' && (
                    <option value={draft.agyAppDataDir}>{draft.agyAppDataDir}</option>
                  )}
              </select>
            </label>
          </>
        ) : (
          <>
            <label className="uaw-field">
              <span>WebSocket URL</span>
              <input
                className="uaw-input"
                required
                placeholder="ws://127.0.0.1:4500 或 wss://host:4500"
                value={draft.wsUrl}
                onChange={(e) => setDraft((d) => ({ ...d, wsUrl: e.target.value }))}
              />
            </label>
            <label className="uaw-field">
              <span>鉴权 Token 环境变量名（可选）</span>
              <input
                className="uaw-input"
                placeholder="例如 CODEX_REMOTE_TOKEN"
                value={draft.wsTokenEnv}
                onChange={(e) => setDraft((d) => ({ ...d, wsTokenEnv: e.target.value }))}
              />
            </label>
          </>
        )}

        {probeResult && (
          <div className={'uaw-notice ' + (probeResult.reachable ? 'is-ok' : 'is-error')}>
            {probeResult.reachable ? (
              <>
                <strong>连接成功</strong>（{probeResult.latencyMs}ms）
                {probeResult.hostname && ` · ${probeResult.hostname} (${probeResult.platform})`}
                {probeResult.kind === 'ssh' && (
                  <div>
                    codex: <code>{probeResult.codexPath || '未检测到'}</code> · agy: <code>{probeResult.agyPath || '未检测到'}</code>
                    {probeResult.agySharedDirExists && (
                      <div>
                        IDE/Hub 会话目录 <code>~/.gemini/antigravity</code>：
                        {probeResult.agySharedAuth ? (
                          <span>已就绪（自动同步）</span>
                        ) : (
                          <span>
                            未登录 CLI（如需同步，请在远端运行{' '}
                            <code>{`${draft.agyBin || 'agy'} acp --app-data-dir antigravity --login`}</code>）
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : (
              <>
                <strong>连接失败：</strong> {probeResult.error}
              </>
            )}
          </div>
        )}

        {error && <div className="uaw-notice is-error">{error}</div>}

        <div className="uaw-modal-foot">
          <button
            type="button"
            className="uaw-btn uaw-btn-secondary"
            disabled={testing || (!draft.host && !draft.wsUrl)}
            onClick={() => void runProbe(draft)}
          >
            {testing ? '探测中…' : '测试连接'}
          </button>
          <button type="submit" className="uaw-btn uaw-btn-primary" disabled={saving}>
            {saving ? '保存中…' : '保存目标'}
          </button>
        </div>
      </form>
    </div>
  )
}

export function TargetsModal({ open, targets = [], targetRuntimes = {}, onClose, onSaved, onSyncTarget }) {
  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  return (
    <div className="uaw-modal-backdrop" onClick={onClose}>
      <div className="uaw-modal uaw-modal-wide" role="dialog" aria-modal="true" aria-label="远程服务器 CLI 管理" onClick={(e) => e.stopPropagation()}>
        <header className="uaw-modal-head">
          <div>
            <h3>远程服务器 CLI 连接管理</h3>
            <p className="uaw-muted">
              通过 OpenSSH 隧道接入远端服务器上的 Codex CLI 与 Antigravity CLI（也支持 Codex 原生 WebSocket）。凭据仅引用本地 SSH Config 或环境变量名，不保存明文密钥。
            </p>
          </div>
          <button type="button" className="uaw-ghost-icon" aria-label="关闭" onClick={onClose}>
            <CloseIcon size={15} />
          </button>
        </header>

        <div className="uaw-modal-body">
          <TargetsManagerPanel
            targets={targets}
            targetRuntimes={targetRuntimes}
            active={open}
            onSaved={onSaved}
            onSyncTarget={onSyncTarget}
          />
        </div>
      </div>
    </div>
  )
}
