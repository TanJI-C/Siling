/**
 * Siling Built-in Public Relay (frp + Local TLS Gateway) Settings Panel.
 *
 * Mounted inside Unified Settings → `远程连接` right above DSH's native
 * login-link & device-pairing approval panel. Zero OrbStack / Docker needed.
 */

import React, { useCallback, useEffect, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { uawRpc } from '../agents/uaw-api.mjs'

const STATE_LABELS = {
  connected: { text: '已打通公网 ✓', cls: 'is-ok' },
  starting: { text: '正在连接中继…', cls: 'is-warn' },
  reconnecting: { text: '断线重连中…', cls: 'is-warn' },
  error: { text: '连接异常', cls: 'is-err' },
  stopped: { text: '未开启', cls: 'is-idle' },
}

export function RemoteRelayPanel() {
  const [status, setStatus] = useState(null)
  const [checks, setChecks] = useState(null)
  const [logs, setLogs] = useState([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [copiedKey, setCopiedKey] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [showLogs, setShowLogs] = useState(false)
  const [qrTab, setQrTab] = useState('app') // 'app' | 'ca'

  const [form, setForm] = useState({
    serverAddr: '',
    serverPort: '7001',
    remotePort: '18444',
    authToken: '',
    clientName: 'siling',
    autoStart: true,
    tlsPort: '3089',
    customDomain: '',
    customCertFile: '',
    customKeyFile: '',
    frpcPath: '',
  })

  const syncFormFromStatus = useCallback((st) => {
    const cfg = st?.config
    if (!cfg) return
    setForm((prev) => ({
      ...prev,
      serverAddr: cfg.serverAddr || '',
      serverPort: String(cfg.serverPort || 7001),
      remotePort: String(cfg.remotePort || 18444),
      authToken: '',
      clientName: cfg.clientName || 'siling',
      autoStart: cfg.autoStart !== false,
      tlsPort: String(cfg.tlsPort || 3089),
      customDomain: cfg.customDomain || '',
      customCertFile: cfg.customCertFile || '',
      customKeyFile: cfg.customKeyFile || '',
      frpcPath: cfg.frpcPath || '',
    }))
  }, [])

  const loadStatus = useCallback(
    async ({ syncForm = false } = {}) => {
      try {
        const res = await uawRpc('remoteRelay.status')
        setStatus(res)
        if (syncForm) syncFormFromStatus(res)
        setError('')
      } catch (err) {
        setError(err?.message || '读取远程中继状态失败')
      } finally {
        setLoading(false)
      }
    },
    [syncFormFromStatus],
  )

  useEffect(() => {
    void loadStatus({ syncForm: true })
  }, [loadStatus])

  const buildConfigPatch = () => {
    const patch = {
      serverAddr: form.serverAddr.trim(),
      serverPort: Number(form.serverPort) || 7001,
      remotePort: Number(form.remotePort) || 18444,
      clientName: form.clientName.trim() || 'siling',
      autoStart: Boolean(form.autoStart),
      tlsPort: Number(form.tlsPort) || 3089,
      customDomain: form.customDomain.trim(),
      customCertFile: form.customCertFile.trim(),
      customKeyFile: form.customKeyFile.trim(),
      frpcPath: form.frpcPath.trim(),
    }
    if (form.authToken.trim()) {
      patch.authToken = form.authToken.trim()
    }
    return patch
  }

  const handleSave = async ({ andStart = false } = {}) => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const patch = buildConfigPatch()
      if (andStart) patch.enabled = true
      const saved = await uawRpc('remoteRelay.saveConfig', {
        config: patch,
        restartIfRunning: !andStart,
      })
      let latest = saved
      if (andStart) {
        latest = await uawRpc('remoteRelay.start')
      }
      setStatus(latest)
      syncFormFromStatus(latest)
      setNotice(andStart ? '配置已保存并启动公网中继' : '中继配置已保存')
    } catch (err) {
      setError(err?.message || '保存中继配置失败')
    } finally {
      setBusy(false)
    }
  }

  const handleToggle = async () => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const isRunning = Boolean(status?.running || status?.state === 'starting' || status?.state === 'reconnecting')
      if (isRunning) {
        const res = await uawRpc('remoteRelay.stop')
        setStatus(res)
        setNotice('已停止公网中继与本地 TLS 网关')
      } else {
        const patch = buildConfigPatch()
        if (patch.serverAddr || patch.authToken) {
          await uawRpc('remoteRelay.saveConfig', { config: { ...patch, enabled: true }, restartIfRunning: false })
        }
        const res = await uawRpc('remoteRelay.start')
        setStatus(res)
        syncFormFromStatus(res)
        setNotice('公网中继已启动')
      }
    } catch (err) {
      setError(err?.message || '切换中继状态失败')
    } finally {
      setBusy(false)
    }
  }

  const handleProbe = async () => {
    setBusy(true)
    setError('')
    try {
      const res = await uawRpc('remoteRelay.probe')
      setStatus(res)
      setChecks(res?.checks || null)
      const logRes = await uawRpc('remoteRelay.logs', { limit: 25 })
      setLogs(Array.isArray(logRes?.lines) ? logRes.lines : [])
    } catch (err) {
      setError(err?.message || '连通性检测失败')
    } finally {
      setBusy(false)
    }
  }

  const handleRestartHost = async () => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await uawRpc('remoteRelay.restartHost')
      setNotice('正在重启工作台以生效新的可信主机配置，几秒后自动重连…')
    } catch (err) {
      setError(err?.message || '重启工作台失败')
    } finally {
      setBusy(false)
    }
  }

  const copyText = async (key, text) => {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      setTimeout(() => setCopiedKey((k) => (k === key ? '' : k)), 1600)
    } catch {
      setError('复制失败，请手动选中复制')
    }
  }

  const stateMeta = STATE_LABELS[status?.state || 'stopped'] || STATE_LABELS.stopped
  const isRunning = Boolean(status?.running || status?.state === 'starting' || status?.state === 'reconnecting')
  const publicUrl = status?.publicUrl || ''
  const caQrUrl = status?.caMobileConfigUrl || ''
  const activeQrUrl = qrTab === 'ca' && caQrUrl ? caQrUrl : publicUrl

  return (
    <section className="uaw-settings-card siling-relay-card" data-siling-remote-relay="">
      <div className="uaw-settings-sec-header">
        <div className="uaw-settings-sec-row siling-relay-header-row">
          <div className="siling-relay-title-wrap">
            <strong>手机远程访问（内置 frp + TLS 托管）</strong>
            <span className={`siling-relay-pill ${stateMeta.cls}`}>{loading ? '检查中…' : stateMeta.text}</span>
          </div>
          <div className="siling-relay-actions">
            <button
              type="button"
              className="uaw-btn"
              disabled={busy || loading}
              onClick={handleProbe}
            >
              检测连通
            </button>
            <button
              type="button"
              className={isRunning ? 'uaw-btn' : 'uaw-btn uaw-btn-primary'}
              disabled={busy || loading}
              onClick={handleToggle}
            >
              {isRunning ? '停止中继' : '开启公网中继'}
            </button>
          </div>
        </div>
        <p>
          直接由 Siling 后台托管本地 HTTPS 网关与轻量 <code>frpc</code> 隧道（无需 OrbStack / Docker）。手机在 4G/5G 下扫码打开后，可在下方「远程连接」里一键批准配对，并「添加到主屏幕」作为轻量 App 使用。
        </p>
      </div>

      {status?.needsHostRestart && (
        <div className="siling-relay-banner is-warn" role="status">
          <div>
            <strong>需重启一次工作台以信任公网地址</strong>
            <p>
              当前 DSH 尚未将 <code>{(status.missingTrustedHosts || []).join(', ')}</code> 加入可信 Host 白名单，手机直接打开可能会遇到 403。
            </p>
          </div>
          <button type="button" className="uaw-btn uaw-btn-primary" disabled={busy} onClick={handleRestartHost}>
            立即重启生效
          </button>
        </div>
      )}

      {(error || status?.lastError) && (
        <div className="siling-relay-banner is-err" role="alert">
          <span>{error || status?.lastError}</span>
        </div>
      )}

      {notice && (
        <div className="siling-relay-banner is-ok" role="status">
          <span>{notice}</span>
        </div>
      )}

      {publicUrl && (
        <div className="siling-relay-access-box">
          <div className="siling-relay-qr-col">
            {!status?.customCert && caQrUrl && (
              <div className="siling-relay-qr-tabs" role="tablist" aria-label="二维码类型">
                <button
                  type="button"
                  role="tab"
                  aria-selected={qrTab === 'app'}
                  className={qrTab === 'app' ? 'is-active' : ''}
                  onClick={() => setQrTab('app')}
                >
                  Siling 手机入口
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={qrTab === 'ca'}
                  className={qrTab === 'ca' ? 'is-active' : ''}
                  onClick={() => setQrTab('ca')}
                >
                  首次安装根证书
                </button>
              </div>
            )}
            <div className="siling-relay-qr-frame">
              <QRCodeSVG
                value={activeQrUrl}
                size={156}
                marginSize={2}
                level="M"
                role="img"
                aria-label={qrTab === 'ca' ? 'Siling 本地 CA 根证书下载二维码' : 'Siling 手机公网访问二维码'}
              />
            </div>
            <span className="siling-relay-qr-caption">
              {qrTab === 'ca' ? '手机扫码安装本地根证书（仅首次）' : '手机相机扫码进入 Siling 手机版'}
            </span>
          </div>

          <div className="siling-relay-guide-col">
            <div className="siling-relay-url-row">
              <span className="siling-relay-url-text" title={publicUrl}>{publicUrl}</span>
              <button
                type="button"
                className="uaw-btn"
                onClick={() => copyText('url', publicUrl)}
              >
                {copiedKey === 'url' ? '已复制 ✓' : '复制地址'}
              </button>
            </div>
            <ol className="siling-relay-steps">
              {!status?.customCert && (
                <li>
                  <strong>首次信任证书（推荐，消除 Safari 告警并支持 PWA）</strong>：点下方下载描述文件后隔空投送到 iPhone 安装，并在「设置 → 通用 → 关于本机 → 证书信任设置」开启信任。
                </li>
              )}
              <li>
                <strong>扫码并配对</strong>：手机打开上方地址后点「申请配对」，在本页下方「远程连接」里点「批准」即完成长期登录。
              </li>
              <li>
                <strong>生成轻量 App</strong>：在 Safari 点「分享 → 添加到主屏幕」（Android Chrome 点「安装应用」），即可全屏使用 Siling。
              </li>
            </ol>
            {!status?.customCert && (
              <div className="siling-relay-cert-links">
                <a
                  className="uaw-btn"
                  href="api/uaw.remote-relay.ca?format=mobileconfig"
                  download="siling-local-ca.mobileconfig"
                >
                  下载 iPhone 描述文件 (.mobileconfig)
                </a>
                <a
                  className="uaw-btn"
                  href="api/uaw.remote-relay.ca?format=crt"
                  download="siling-local-ca.crt"
                >
                  下载 Android 根证书 (.crt)
                </a>
              </div>
            )}
          </div>
        </div>
      )}

      {checks && (
        <div className="siling-relay-checks">
          <span className={checks.upstreamOk ? 'is-ok' : 'is-err'}>
            本机 Siling ({status?.upstreamPort || 3081}) {checks.upstreamOk ? '✓' : '✗'}
          </span>
          <span className={checks.gatewayOk ? 'is-ok' : 'is-err'}>
            本地 TLS 网关 ({status?.gatewayPort || form.tlsPort}) {checks.gatewayOk ? '✓' : '✗'}
          </span>
          <span className={checks.controlOk ? 'is-ok' : 'is-err'}>
            中继控制 ({form.serverAddr}:{form.serverPort}) {checks.controlOk ? '✓' : '✗'}
          </span>
          <span className={checks.publicOk ? 'is-ok' : 'is-err'}>
            公网端口 ({form.remotePort}) {checks.publicOk ? '✓' : '✗'}
          </span>
        </div>
      )}

      <div className="siling-relay-form-grid">
        <label className="siling-relay-field">
          <span>中继服务器 IP / 域名</span>
          <input
            type="text"
            className="uaw-settings-input"
            placeholder="例如 203.0.113.10"
            value={form.serverAddr}
            onChange={(e) => setForm((f) => ({ ...f, serverAddr: e.target.value }))}
          />
        </label>
        <label className="siling-relay-field">
          <span>控制端口</span>
          <input
            type="number"
            className="uaw-settings-input"
            value={form.serverPort}
            onChange={(e) => setForm((f) => ({ ...f, serverPort: e.target.value }))}
          />
        </label>
        <label className="siling-relay-field">
          <span>认领公网端口</span>
          <input
            type="number"
            className="uaw-settings-input"
            value={form.remotePort}
            onChange={(e) => setForm((f) => ({ ...f, remotePort: e.target.value }))}
          />
        </label>
        <label className="siling-relay-field">
          <span>设备标识（英文）</span>
          <input
            type="text"
            className="uaw-settings-input"
            placeholder="例如 tanji"
            value={form.clientName}
            onChange={(e) => setForm((f) => ({ ...f, clientName: e.target.value }))}
          />
        </label>
        <label className="siling-relay-field siling-relay-field-wide">
          <span>
            共享中继密钥（frp Token）
            {status?.config?.hasAuthToken && (
              <em className="siling-relay-hint">已保存（{status.config.authTokenMasked}），留空保持不变</em>
            )}
          </span>
          <input
            type="password"
            className="uaw-settings-input"
            placeholder={status?.config?.hasAuthToken ? '留空沿用已保存密钥' : '粘贴 frp Token'}
            value={form.authToken}
            onChange={(e) => setForm((f) => ({ ...f, authToken: e.target.value }))}
          />
        </label>
      </div>

      <div className="siling-relay-footer-row">
        <label className="siling-relay-checkbox">
          <input
            type="checkbox"
            checked={form.autoStart}
            onChange={(e) => setForm((f) => ({ ...f, autoStart: e.target.checked }))}
          />
          <span>打开 Siling 时自动启动公网中继</span>
        </label>
        <div className="siling-relay-actions">
          <button
            type="button"
            className="uaw-btn"
            onClick={() => setShowAdvanced((v) => !v)}
          >
            {showAdvanced ? '收起高级选项' : '高级选项'}
          </button>
          <button
            type="button"
            className="uaw-btn"
            onClick={async () => {
              const next = !showLogs
              setShowLogs(next)
              if (next) {
                const res = await uawRpc('remoteRelay.logs', { limit: 25 }).catch(() => null)
                if (Array.isArray(res?.lines)) setLogs(res.lines)
              }
            }}
          >
            {showLogs ? '隐藏日志' : '查看日志'}
          </button>
          <button
            type="button"
            className="uaw-btn"
            disabled={busy}
            onClick={() => handleSave({ andStart: false })}
          >
            仅保存
          </button>
          <button
            type="button"
            className="uaw-btn uaw-btn-primary"
            disabled={busy}
            onClick={() => handleSave({ andStart: true })}
          >
            保存并启动
          </button>
        </div>
      </div>

      {showAdvanced && (
        <div className="siling-relay-form-grid siling-relay-advanced">
          <label className="siling-relay-field">
            <span>本地 TLS 网关端口</span>
            <input
              type="number"
              className="uaw-settings-input"
              value={form.tlsPort}
              onChange={(e) => setForm((f) => ({ ...f, tlsPort: e.target.value }))}
            />
          </label>
          <label className="siling-relay-field">
            <span>自定义域名（可选）</span>
            <input
              type="text"
              className="uaw-settings-input"
              placeholder="例如 siling.example.com"
              value={form.customDomain}
              onChange={(e) => setForm((f) => ({ ...f, customDomain: e.target.value }))}
            />
          </label>
          <label className="siling-relay-field">
            <span>自定义证书路径（可选）</span>
            <input
              type="text"
              className="uaw-settings-input"
              placeholder="留空自动签发本地 CA 证书"
              value={form.customCertFile}
              onChange={(e) => setForm((f) => ({ ...f, customCertFile: e.target.value }))}
            />
          </label>
          <label className="siling-relay-field">
            <span>自定义私钥路径（可选）</span>
            <input
              type="text"
              className="uaw-settings-input"
              placeholder="PEM 无口令私钥"
              value={form.customKeyFile}
              onChange={(e) => setForm((f) => ({ ...f, customKeyFile: e.target.value }))}
            />
          </label>
          <label className="siling-relay-field siling-relay-field-wide">
            <span>
              frpc 路径（{status?.frpcFound ? `已检测：${status.frpcPath}` : '未检测到，请 brew install frpc'}）
            </span>
            <input
              type="text"
              className="uaw-settings-input"
              placeholder="留空自动定位 /opt/homebrew/bin/frpc"
              value={form.frpcPath}
              onChange={(e) => setForm((f) => ({ ...f, frpcPath: e.target.value }))}
            />
          </label>
        </div>
      )}

      {showLogs && (
        <pre className="siling-relay-logs">
          {logs.length > 0 ? logs.join('\n') : '暂无 frpc 运行日志'}
        </pre>
      )}
    </section>
  )
}
