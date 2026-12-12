/**
 * Mail Workspace Modals:
 * 1. AccountModal — Multi-account onboarding & settings tailored for Gmail, University Email, QQ Mail, and Custom IMAP/SMTP + OAuth2 / Local Proxy.
 * 2. ExportNoteModal — Archive an email thread as a structured Markdown note into Library (`普通笔记` / `具身学习日志`).
 */

import React, { useEffect, useMemo, useState } from 'react'
import { formatKeepAliveMode, formatRelativeAgo, mailRpc } from './mail-api.mjs'

const QUICK_PROVIDERS = [
  { id: 'gmail', label: '谷歌邮箱', sub: 'Gmail', color: '#ea4335' },
  { id: 'university-imap', label: '学校邮箱', sub: 'Coremail / IMAP', color: '#2563eb' },
  { id: 'university-o365', label: '校邮 O365', sub: 'Outlook 教育版', color: '#0284c7' },
  { id: 'qq', label: 'QQ 邮箱', sub: '16 位授权码', color: '#f59e0b' },
  { id: 'university-exmail-qq', label: '腾讯企业邮', sub: '高校/企业托管', color: '#0ea5e9' },
  { id: 'custom', label: '其他 / 自定义', sub: '163 / iCloud / 代理', color: '#8b5cf6' },
]

const COLOR_SWATCHES = ['#ea4335', '#2563eb', '#f59e0b', '#10b981', '#0284c7', '#8b5cf6', '#ec4899', '#f97316']

const AUTH_LABELS = {
  password: '应用密码 / 授权码',
  'oauth2-google': 'Google OAuth 2.0',
  'oauth2-microsoft': 'Microsoft OAuth 2.0',
  'local-proxy': '本地代理 (email-oauth2-proxy / DavMail)',
}

export function MailAccountEditor({
  initialAccount = null,
  initialPresetId = '',
  presets = [],
  credentialBackend = 'keychain',
  onCancel,
  onSaved,
  onDeleted,
  inline = true,
}) {
  const isEdit = Boolean(initialAccount?.id)
  const presetById = useMemo(() => new Map(presets.map((p) => [p.id, p])), [presets])

  const defaultPreset = presetById.get(initialAccount?.presetId || initialPresetId || 'gmail') || presets[0] || {
    id: 'custom',
    color: '#2563eb',
    defaultAuthType: 'password',
    supportedAuthTypes: ['password', 'oauth2-google', 'oauth2-microsoft', 'local-proxy'],
    imap: { host: '', port: 993, secure: true },
    smtp: { host: '', port: 465, secure: true },
    hints: {},
  }

  const [presetId, setPresetId] = useState(initialAccount?.presetId || initialPresetId || defaultPreset.id)
  const [name, setName] = useState(initialAccount?.name || '')
  const [email, setEmail] = useState(initialAccount?.email || '')
  const [username, setUsername] = useState(initialAccount?.username || '')
  const [color, setColor] = useState(initialAccount?.color || defaultPreset.color || '#2563eb')
  const [authType, setAuthType] = useState(initialAccount?.authType || defaultPreset.defaultAuthType || 'password')
  const [password, setPassword] = useState('')
  const [oauthClientId, setOauthClientId] = useState(initialAccount?.credentials?.oauthClientId || '')
  const [oauthClientSecret, setOauthClientSecret] = useState('')
  const [imapHost, setImapHost] = useState(initialAccount?.imap?.host ?? defaultPreset.imap?.host ?? '')
  const [imapPort, setImapPort] = useState(initialAccount?.imap?.port ?? defaultPreset.imap?.port ?? 993)
  const [imapSecure, setImapSecure] = useState(initialAccount?.imap?.secure ?? defaultPreset.imap?.secure ?? true)
  const [smtpHost, setSmtpHost] = useState(initialAccount?.smtp?.host ?? defaultPreset.smtp?.host ?? '')
  const [smtpPort, setSmtpPort] = useState(initialAccount?.smtp?.port ?? defaultPreset.smtp?.port ?? 465)
  const [smtpSecure, setSmtpSecure] = useState(initialAccount?.smtp?.secure ?? defaultPreset.smtp?.secure ?? true)
  const [syncIntervalSec, setSyncIntervalSec] = useState(initialAccount?.syncIntervalSec ?? 180)
  const [initialSyncLimit, setInitialSyncLimit] = useState(initialAccount?.initialSyncLimit ?? 100)
  const [enabled, setEnabled] = useState(initialAccount?.enabled ?? true)
  const [showAdvanced, setShowAdvanced] = useState(isEdit || presetId === 'university-imap' || presetId === 'custom')
  const [alternateHosts, setAlternateHosts] = useState([])

  const [testing, setTesting] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const [testResult, setTestResult] = useState(null)
  const [saving, setSaving] = useState(false)
  const [oauthBusy, setOauthBusy] = useState(false)
  const [error, setError] = useState('')
  const [savedAccountId, setSavedAccountId] = useState(initialAccount?.id || '')
  const [liveKeepAlive, setLiveKeepAlive] = useState(initialAccount?.keepAlive || null)

  // Hydrate preset defaults once presets finish loading asynchronously
  useEffect(() => {
    if (isEdit || !presets.length) return
    const p = presetById.get(presetId)
    if (!p) return
    if (!imapHost && p.imap?.host) {
      setImapHost(p.imap.host)
      setImapPort(p.imap.port || 993)
      setImapSecure(Boolean(p.imap.secure))
    }
    if (!smtpHost && p.smtp?.host) {
      setSmtpHost(p.smtp.host)
      setSmtpPort(p.smtp.port || 465)
      setSmtpSecure(Boolean(p.smtp.secure))
    }
  }, [isEdit, presets, presetById, presetId])

  useEffect(() => {
    const onMsg = (e) => {
      if (e.data?.type === 'siling-mail-oauth') {
        setOauthBusy(false)
        if (e.data.ok) {
          setTestResult({ ok: true, message: 'OAuth 授权已完成并自动保存令牌，可以开始同步！' })
          setError('')
        } else {
          setError(e.data.message || 'OAuth 授权失败')
        }
      }
    }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [])

  const currentPreset = presetById.get(presetId) || defaultPreset
  const supportedAuth = currentPreset?.supportedAuthTypes || ['password', 'oauth2-google', 'oauth2-microsoft', 'local-proxy']
  const hint = currentPreset?.hints?.[authType] || ''
  const callbackUri = `${window.location.origin}/api/mail.oauth.callback`

  function applyPreset(nextId) {
    const p = presetById.get(nextId)
    setPresetId(nextId)
    setTestResult(null)
    setError('')
    if (!p) return
    setColor(p.color || '#2563eb')
    const nextAuth = p.defaultAuthType || 'password'
    setAuthType(nextAuth)
    if (p.imap?.host) {
      setImapHost(p.imap.host)
      setImapPort(p.imap.port || 993)
      setImapSecure(Boolean(p.imap.secure))
    }
    if (p.smtp?.host) {
      setSmtpHost(p.smtp.host)
      setSmtpPort(p.smtp.port || 465)
      setSmtpSecure(Boolean(p.smtp.secure))
    }
    if (nextId === 'university-imap' || nextId === 'custom') setShowAdvanced(true)
  }

  function handleAuthTypeChange(nextAuth) {
    setAuthType(nextAuth)
    setTestResult(null)
    setError('')
    if (nextAuth === 'local-proxy') {
      const pd = currentPreset?.proxyDefaults || {
        imapHost: '127.0.0.1',
        imapPort: 1993,
        imapSecure: false,
        smtpHost: '127.0.0.1',
        smtpPort: 1587,
        smtpSecure: false,
      }
      setImapHost(pd.imapHost)
      setImapPort(pd.imapPort)
      setImapSecure(pd.imapSecure)
      setSmtpHost(pd.smtpHost)
      setSmtpPort(pd.smtpPort)
      setSmtpSecure(pd.smtpSecure)
      setShowAdvanced(true)
    } else if (currentPreset?.imap?.host && imapHost === '127.0.0.1') {
      setImapHost(currentPreset.imap.host)
      setImapPort(currentPreset.imap.port || 993)
      setImapSecure(Boolean(currentPreset.imap.secure))
      setSmtpHost(currentPreset.smtp?.host || '')
      setSmtpPort(currentPreset.smtp?.port || 465)
      setSmtpSecure(Boolean(currentPreset.smtp?.secure))
    }
  }

  async function handleEmailBlur() {
    const trimmed = email.trim()
    if (!trimmed || !trimmed.includes('@') || isEdit) return
    try {
      const { suggestion } = await mailRpc('presets.suggest', { email: trimmed })
      if (!suggestion) return
      if (!name.trim()) {
        const p = presetById.get(suggestion.presetId)
        setName(p?.shortName ? `${p.shortName} (${trimmed.split('@')[0]})` : trimmed.split('@')[0])
      }
      if (!username.trim()) setUsername(trimmed)
      setAlternateHosts(suggestion.alternateHosts || [])
      if (suggestion.presetId === 'university-imap' || suggestion.presetId !== presetId) {
        setPresetId(suggestion.presetId)
        setColor(suggestion.color || '#2563eb')
        setAuthType(suggestion.authType || 'password')
        if (suggestion.imap?.host) {
          setImapHost(suggestion.imap.host)
          setImapPort(suggestion.imap.port || 993)
          setImapSecure(Boolean(suggestion.imap.secure))
        }
        if (suggestion.smtp?.host) {
          setSmtpHost(suggestion.smtp.host)
          setSmtpPort(suggestion.smtp.port || 465)
          setSmtpSecure(Boolean(suggestion.smtp.secure))
        }
        if (suggestion.presetId === 'university-imap') setShowAdvanced(true)
      }
    } catch {
      // ignore suggestion failure
    }
  }

  function buildPayload() {
    return {
      ...(savedAccountId ? { id: savedAccountId } : {}),
      name: name.trim() || email.trim().split('@')[0] || '我的邮箱',
      email: email.trim(),
      username: username.trim() || email.trim(),
      presetId,
      color,
      authType,
      password,
      oauthClientId: oauthClientId.trim(),
      oauthClientSecret,
      imap: { host: imapHost.trim(), port: Number(imapPort) || 993, secure: Boolean(imapSecure) },
      smtp: { host: smtpHost.trim(), port: Number(smtpPort) || 465, secure: Boolean(smtpSecure) },
      syncIntervalSec: Number(syncIntervalSec) || 180,
      initialSyncLimit: Number(initialSyncLimit) || 100,
      enabled,
    }
  }

  async function handleTest() {
    setTesting(true)
    setError('')
    setTestResult(null)
    try {
      const res = await mailRpc('account.test', {
        account: { ...buildPayload(), accountId: savedAccountId || undefined },
      })
      setTestResult({
        ok: true,
        message: `IMAP 连接成功（${res.folderCount} 个文件夹，${formatKeepAliveMode(res.keepAliveMode)}，${res.latencyMs}ms）${
          res.smtpOk ? ' · SMTP 验证通过' : res.smtpWarning ? ` · SMTP 提醒：${res.smtpWarning}` : ''
        }`,
      })
    } catch (err) {
      setError(err.message || '连接测试失败')
    } finally {
      setTesting(false)
    }
  }

  async function handleStartOAuth() {
    setOauthBusy(true)
    setError('')
    try {
      // Ensure account exists first so tokens can bind to its ID
      const saved = await mailRpc('account.save', { account: buildPayload() })
      const accId = saved.account.id
      setSavedAccountId(accId)
      const res = await mailRpc('account.oauth.start', {
        accountId: accId,
        authType,
        email: email.trim(),
        clientId: oauthClientId.trim(),
        clientSecret: oauthClientSecret,
      })
      window.open(res.authUrl, 'siling-mail-oauth', 'width=560,height=680,noopener=no')
    } catch (err) {
      setOauthBusy(false)
      setError(err.message || '启动 OAuth 授权失败')
    }
  }

  async function handleSave(triggerSync = true) {
    setSaving(true)
    setError('')
    try {
      const res = await mailRpc('account.save', { account: buildPayload() })
      await onSaved?.(res.account, { triggerSync })
      onCancel?.()
    } catch (err) {
      setError(err.message || '保存邮箱账号失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleReconnectNow() {
    if (!savedAccountId || reconnecting) return
    setReconnecting(true)
    setError('')
    setTestResult(null)
    try {
      const res = await mailRpc('account.reconnect', { accountId: savedAccountId, sync: true })
      if (res?.account?.keepAlive) setLiveKeepAlive(res.account.keepAlive)
      setTestResult({
        ok: true,
        message: `保活连接已重新建立（${formatKeepAliveMode(res?.account?.keepAlive?.mode || res?.probe?.mode)}）并完成增量同步`,
      })
      onSaved?.(res.account, { triggerSync: false })
    } catch (err) {
      setError(err.message || '立即重连失败')
    } finally {
      setReconnecting(false)
    }
  }

  async function handleDelete() {
    if (!initialAccount?.id) return
    if (!window.confirm(`确定移除邮箱「${initialAccount.name} (${initialAccount.email})」及本地缓存邮件吗？远端服务器上的邮件不会被删除。`)) {
      return
    }
    setSaving(true)
    try {
      await mailRpc('account.delete', { accountId: initialAccount.id })
      await onDeleted?.(initialAccount.id)
      onCancel?.()
    } catch (err) {
      setError(err.message || '删除失败')
    } finally {
      setSaving(false)
    }
  }

  const isOAuth = authType === 'oauth2-google' || authType === 'oauth2-microsoft'

  return (
    <div className={inline ? 'mail-account-editor-inline' : 'mail-modal'} data-mail-account-editor="">
      <div className={inline ? 'mail-editor-inline-head' : 'mail-modal-head'}>
        <div>
          <h3>{isEdit ? '管理邮箱账号' : '添加邮箱账号'}</h3>
          <p className="mail-modal-sub">
            支持谷歌邮箱、学校邮箱、QQ 邮箱及任意 IMAP/SMTP · 凭证托管于{' '}
            <strong>{credentialBackend === 'keychain' ? 'macOS 钥匙串 (Keychain)' : '本地加密保险库'}</strong>
          </p>
        </div>
        {inline ? (
          <button type="button" className="uaw-mini-btn" onClick={onCancel}>
            ← 返回账号列表
          </button>
        ) : (
          <button type="button" className="uaw-ghost-icon" aria-label="关闭" onClick={onCancel}>
            ✕
          </button>
        )}
      </div>

      <div className={inline ? 'mail-editor-inline-body' : 'mail-modal-body'}>
          {isEdit && liveKeepAlive && (
            <div className="mail-health-box">
              <div className="mail-health-row">
                <span className="mail-health-title">
                  连接保活状态：
                  <strong>
                    {liveKeepAlive.state === 'connected'
                      ? '在线保活中'
                      : liveKeepAlive.state === 'reconnecting'
                        ? '连接波动 · 自动重连保活中'
                        : liveKeepAlive.state === 'syncing'
                          ? '正在同步'
                          : liveKeepAlive.state === 'auth_error'
                            ? '认证失效（需更新密码/授权）'
                            : liveKeepAlive.state === 'degraded'
                              ? '连接异常（持续自动重试中）'
                              : liveKeepAlive.state === 'disabled'
                                ? '已停用'
                                : '待机'}
                  </strong>
                </span>
                <button
                  type="button"
                  className="mail-mini-btn"
                  disabled={reconnecting || !enabled}
                  onClick={handleReconnectNow}
                >
                  {reconnecting ? '重连中…' : '↻ 立即重连保活'}
                </button>
              </div>
              <div className="mail-health-meta">
                <span>模式：{formatKeepAliveMode(liveKeepAlive.mode)}</span>
                <span>
                  最近心跳：{formatRelativeAgo(liveKeepAlive.lastHeartbeatAt)}
                  {liveKeepAlive.latencyMs != null ? ` (${liveKeepAlive.latencyMs}ms)` : ''}
                </span>
                <span>已自动恢复：{liveKeepAlive.totalReconnects || 0} 次</span>
              </div>
              {liveKeepAlive.lastError && (
                <div className="mail-health-err">最近记录：{liveKeepAlive.lastError}</div>
              )}
            </div>
          )}

          {!isEdit && (
            <div className="mail-preset-grid" role="group" aria-label="快捷选择邮箱类型">
              {QUICK_PROVIDERS.map((qp) => (
                <button
                  key={qp.id}
                  type="button"
                  className={'mail-preset-card' + (presetId === qp.id ? ' is-selected' : '')}
                  onClick={() => applyPreset(qp.id)}
                >
                  <span className="mail-preset-dot" style={{ background: qp.color }} />
                  <strong>{qp.label}</strong>
                  <span>{qp.sub}</span>
                </button>
              ))}
            </div>
          )}

          <div className="mail-form-grid">
            <label className="mail-field">
              <span>邮箱地址 *</span>
              <input
                type="email"
                placeholder="例如 name@gmail.com / student@university.edu.cn / 123456@qq.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                onBlur={handleEmailBlur}
                autoFocus={!isEdit}
              />
            </label>
            <label className="mail-field">
              <span>账号显示名称</span>
              <input
                type="text"
                placeholder="例如：谷歌主力 / 学校邮箱 / QQ"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          </div>

          <div className="mail-form-row">
            <label className="mail-field mail-field-grow">
              <span>认证方式</span>
              <select value={authType} onChange={(e) => handleAuthTypeChange(e.target.value)}>
                {supportedAuth.map((at) => (
                  <option key={at} value={at}>
                    {AUTH_LABELS[at] || at}
                  </option>
                ))}
              </select>
            </label>

            <div className="mail-field">
              <span>标识色</span>
              <div className="mail-color-row">
                {COLOR_SWATCHES.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={'mail-color-swatch' + (color === c ? ' is-selected' : '')}
                    style={{ background: c }}
                    aria-label={`选择颜色 ${c}`}
                    onClick={() => setColor(c)}
                  />
                ))}
              </div>
            </div>
          </div>

          {hint && <div className="mail-hint-box">{hint}</div>}

          {alternateHosts.length > 0 && (
            <div className="mail-alt-hosts">
              <span>高校常见服务器快选：</span>
              <div className="mail-alt-chips">
                {alternateHosts.map((h) => (
                  <button
                    key={h.label}
                    type="button"
                    className="mail-chip-btn"
                    onClick={() => {
                      setImapHost(h.imap)
                      setSmtpHost(h.smtp)
                      if (h.imap === 'outlook.office365.com') {
                        setSmtpPort(587)
                        setSmtpSecure(false)
                        setAuthType('oauth2-microsoft')
                      }
                      setShowAdvanced(true)
                    }}
                  >
                    {h.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {!isOAuth ? (
            <label className="mail-field">
              <span>
                {authType === 'local-proxy'
                  ? '本地代理登录密码 / 占位口令'
                  : presetId === 'qq'
                    ? 'QQ 邮箱 16 位授权码 *'
                    : presetId === 'gmail'
                      ? 'Google 应用专用密码 (App Password) *'
                      : '邮箱密码 / 客户端授权码 *'}
                {initialAccount?.credentials?.hasPassword && (
                  <em className="mail-field-badge">已保存 ({initialAccount.credentials.passwordPreview})，留空则保持不变</em>
                )}
              </span>
              <input
                type="password"
                autoComplete="new-password"
                placeholder={initialAccount?.credentials?.hasPassword ? '留空保持已存密钥，或输入新授权码覆盖' : '输入授权码或应用专用密码'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
          ) : (
            <div className="mail-oauth-box">
              <div className="mail-form-grid">
                <label className="mail-field">
                  <span>OAuth Client ID *</span>
                  <input
                    type="text"
                    placeholder="从 Google Cloud / Azure Portal 获取"
                    value={oauthClientId}
                    onChange={(e) => setOauthClientId(e.target.value)}
                  />
                </label>
                <label className="mail-field">
                  <span>OAuth Client Secret（PKCE 公共客户端可留空）</span>
                  <input
                    type="password"
                    placeholder={initialAccount?.credentials?.hasOAuthClientSecret ? '已保存，留空保持不变' : '可选'}
                    value={oauthClientSecret}
                    onChange={(e) => setOauthClientSecret(e.target.value)}
                  />
                </label>
              </div>
              <div className="mail-oauth-meta">
                <span>
                  本机回调 URI：<code>{callbackUri}</code>
                </span>
                <button
                  type="button"
                  className="mail-btn mail-btn-secondary"
                  disabled={oauthBusy || !oauthClientId.trim() || !email.trim()}
                  onClick={handleStartOAuth}
                >
                  {oauthBusy ? '等待浏览器完成授权…' : initialAccount?.credentials?.hasOAuthTokens ? '重新 OAuth 授权' : '浏览器 OAuth 授权登录 ↗'}
                </button>
              </div>
            </div>
          )}

          <div className="mail-advanced-toggle">
            <button type="button" className="mail-link-btn" onClick={() => setShowAdvanced((v) => !v)}>
              {showAdvanced ? '▾ 收起 IMAP / SMTP 服务器与同步设置' : '▸ 展开 IMAP / SMTP 服务器与同步设置'}
            </button>
          </div>

          {showAdvanced && (
            <div className="mail-advanced-box">
              <div className="mail-form-grid">
                <label className="mail-field">
                  <span>IMAP 收件服务器</span>
                  <input type="text" value={imapHost} onChange={(e) => setImapHost(e.target.value)} placeholder="imap.example.com" />
                </label>
                <div className="mail-port-group">
                  <label className="mail-field">
                    <span>端口</span>
                    <input type="number" value={imapPort} onChange={(e) => setImapPort(e.target.value)} />
                  </label>
                  <label className="mail-check">
                    <input type="checkbox" checked={imapSecure} onChange={(e) => setImapSecure(e.target.checked)} />
                    <span>SSL/TLS</span>
                  </label>
                </div>
              </div>
              <div className="mail-form-grid">
                <label className="mail-field">
                  <span>SMTP 发件服务器</span>
                  <input type="text" value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} placeholder="smtp.example.com" />
                </label>
                <div className="mail-port-group">
                  <label className="mail-field">
                    <span>端口</span>
                    <input type="number" value={smtpPort} onChange={(e) => setSmtpPort(e.target.value)} />
                  </label>
                  <label className="mail-check">
                    <input type="checkbox" checked={smtpSecure} onChange={(e) => setSmtpSecure(e.target.checked)} />
                    <span>SSL/TLS</span>
                  </label>
                </div>
              </div>
              <div className="mail-form-grid">
                <label className="mail-field">
                  <span>登录用户名（默认同邮箱地址）</span>
                  <input type="text" value={username} onChange={(e) => setUsername(e.target.value)} placeholder={email || 'user@domain.com'} />
                </label>
                <div className="mail-port-group">
                  <label className="mail-field">
                    <span>每文件夹拉取封数</span>
                    <input type="number" min={10} max={1000} value={initialSyncLimit} onChange={(e) => setInitialSyncLimit(e.target.value)} />
                  </label>
                  <label className="mail-field">
                    <span>轮询秒数</span>
                    <input type="number" min={30} max={3600} value={syncIntervalSec} onChange={(e) => setSyncIntervalSec(e.target.value)} />
                  </label>
                </div>
              </div>
              {isEdit && (
                <label className="mail-check">
                  <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                  <span>启用后台自动同步与自动保活（IDLE / NOOP 心跳）</span>
                </label>
              )}
            </div>
          )}

          {testResult && (
            <div className="mail-banner mail-banner-ok" role="status">
              ✓ {testResult.message}
            </div>
          )}
          {error && (
            <div className="mail-banner mail-banner-err" role="alert">
              {error}
            </div>
          )}
        </div>

        <div className={inline ? 'mail-editor-inline-foot' : 'mail-modal-foot'}>
          <div className="mail-modal-foot-left">
            {isEdit && (
              <button type="button" className="mail-btn mail-btn-danger" disabled={saving} onClick={handleDelete}>
                移除此账号
              </button>
            )}
            <button type="button" className="mail-btn mail-btn-secondary" disabled={testing || !email.trim() || !imapHost.trim()} onClick={handleTest}>
              {testing ? '正在测试连接…' : '测试连接'}
            </button>
          </div>
          <div className="mail-modal-foot-right">
            <button type="button" className="mail-btn mail-btn-ghost" onClick={onCancel}>
              取消
            </button>
            <button
              type="button"
              className="mail-btn mail-btn-primary"
              disabled={saving || !email.trim()}
              onClick={() => handleSave(true)}
            >
              {saving ? '保存中…' : isEdit ? '保存设置' : '保存并同步'}
            </button>
          </div>
        </div>
    </div>
  )
}

export function AccountModal({ open, onClose, ...rest }) {
  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  return (
    <div
      className="mail-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={rest.initialAccount?.id ? '编辑邮箱账号' : '添加邮箱账号'}
      onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}
    >
      <MailAccountEditor {...rest} inline={false} onCancel={onClose} />
    </div>
  )
}

export function ExportNoteModal({ open, thread, onClose, onExported }) {
  const [target, setTarget] = useState('notes')
  const [group, setGroup] = useState('外部资料')
  const [title, setTitle] = useState(thread?.subject || '')
  const [summary, setSummary] = useState('')
  const [extraMarkdown, setExtraMarkdown] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (open && thread) {
      setTitle(thread.subject || '邮件记录')
      setSummary(thread.messages?.[thread.messages.length - 1]?.snippet || '')
      setExtraMarkdown('')
      setError('')
    }
  }, [open, thread])

  if (!open || !thread) return null

  async function submit(e) {
    e.preventDefault()
    setSaving(true)
    setError('')
    try {
      const res = await mailRpc('thread.exportNote', {
        threadId: thread.threadId,
        target,
        group,
        title: title.trim(),
        summary: summary.trim(),
        extraMarkdown: extraMarkdown.trim(),
      })
      onExported?.(res)
      onClose()
    } catch (err) {
      setError(err.message || '保存笔记失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="mail-modal-backdrop" role="dialog" aria-modal="true" aria-label="归档邮件到笔记库" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="mail-modal mail-modal-sm" onSubmit={submit}>
        <div className="mail-modal-head">
          <div>
            <h2>归档邮件到 Library 笔记库</h2>
            <p className="mail-modal-sub">自动生成统一 Layer 0 YAML Frontmatter 检索元信息并保留原始往来事实。</p>
          </div>
          <button type="button" className="uaw-ghost-icon" aria-label="关闭" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="mail-modal-body">
          <div className="mail-form-grid">
            <label className="mail-field">
              <span>目标笔记库</span>
              <select value={target} onChange={(e) => setTarget(e.target.value)}>
                <option value="notes">普通笔记</option>
                <option value="journal">具身学习日志</option>
              </select>
            </label>
            <label className="mail-field">
              <span>分类目录</span>
              <select value={group} onChange={(e) => setGroup(e.target.value)}>
                <option value="外部资料">外部资料</option>
                <option value="专题笔记">专题笔记</option>
                <option value="每日日志">每日日志</option>
              </select>
            </label>
          </div>
          <label className="mail-field">
            <span>笔记标题</span>
            <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} required />
          </label>
          <label className="mail-field">
            <span>检索摘要（retrieval_summary）</span>
            <input type="text" value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="一句话概括这封邮件的核心结论或待办" />
          </label>
          <label className="mail-field">
            <span>附加个人备注 / 摘要（可选）</span>
            <textarea rows={4} value={extraMarkdown} onChange={(e) => setExtraMarkdown(e.target.value)} placeholder="可粘贴 AI 整理的要点或行动项…" />
          </label>
          {error && (
            <div className="mail-banner mail-banner-err" role="alert">
              {error}
            </div>
          )}
        </div>
        <div className="mail-modal-foot">
          <div />
          <div className="mail-modal-foot-right">
            <button type="button" className="mail-btn mail-btn-ghost" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="mail-btn mail-btn-primary" disabled={saving || !title.trim()}>
              {saving ? '保存中…' : '保存为 Markdown 笔记'}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}
