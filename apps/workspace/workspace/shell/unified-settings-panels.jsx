/**
 * Modular settings panels for the global Unified Settings Center:
 *  - Appearance & Font Size controls (bound live to DSH `ctx.theme`)
 *  - Re-exports `DesktopAssistantPanel` (`./settings-desktop-panel.jsx`) &
 *    `ShortcutsSettingsPanel` (`./settings-shortcuts-panel.jsx`)
 *  - Per-workspace extra settings panels (`agents`, `library`, `personal`, `mail`)
 */

import React, { useEffect, useState } from 'react'
import {
  CheckIcon,
  CpuIcon,
  RefreshIcon,
  ServerIcon,
  ShieldIcon,
  SparkleIcon,
  RuntimeMark,
} from '../agents/uaw-icons.jsx'
import { TargetsManagerPanel } from '../agents/uaw-modals.jsx'
import { MailAccountEditor } from '../mail/mail-modals.jsx'
import { applySilingAccent, readSilingAccent, SILING_ACCENT_EVENT } from '../shared/siling-brand.jsx'
import { ClipAutoBucketSettingsSection } from '../capture/clip-bucket-tools.jsx'
import { SwitchControl } from './settings-controls.jsx'

export { DesktopAssistantPanel } from './settings-desktop-panel.jsx'
export { ShortcutsSettingsPanel } from './settings-shortcuts-panel.jsx'

const ACCENT_OPTIONS = [
  { id: 'crimson', label: '司灵绯红（默认）', desc: 'Logo 同源 #E02424 绯红主色 · 45° 菱钻呼吸' },
  { id: 'blue', label: '原生科技蓝', desc: '恢复 DeepSeek Harness 默认蓝色强调色' },
]

const THEME_OPTIONS = [
  { id: 'light', label: '浅色', desc: '明亮清晰的工作台配色' },
  { id: 'dark', label: '深色', desc: '低眩光暗色主题' },
  { id: 'system', label: '跟随系统', desc: '自动跟随 macOS / 浏览器外观' },
]

const FONT_ROLE_META = [
  { role: 'text', label: '正文字号', min: 10, max: 22, fallback: 14 },
  { role: 'code', label: '代码字号', min: 10, max: 16, fallback: 11 },
  { role: 'terminal', label: '终端字号', min: 10, max: 20, fallback: 13 },
]

const MEETING_ENGINE_OPTIONS = [
  { id: 'doubao-flash', label: '豆包语音极速版 API（火山引擎 · 中文/中英混排高精度）' },
  { id: 'local-auto', label: '本地离线自动（优先 MLX / Whisper · 离线免费）' },
  { id: 'local-mlx-whisper', label: '本地 MLX-Whisper（Apple Silicon 离线免费）' },
  { id: 'local-whisper', label: '本地 OpenAI Whisper（离线免费）' },
  { id: 'local-whisper-cpp', label: '本地 whisper.cpp CLI（离线免费）' },
  { id: 'local-command', label: '自定义本地 ASR 命令（SenseVoice / FunASR）' },
]

const MEETING_LOCAL_MODELS = ['tiny', 'base', 'small', 'medium', 'large-v3', 'large-v3-turbo']
const MEETING_TARGET_OPTIONS = [
  { id: 'journal', label: '具身学习日志' },
  { id: 'notes', label: '普通笔记' },
  { id: 'research-notes', label: '研究笔记库（notes CLI）' },
]
const MEETING_GROUP_OPTIONS = ['专题笔记', '外部资料', '每日日志']


export function AppearanceSection({
  themeState,
  onThemeChange,
  onFontSizeChange,
  clipperStatus,
  clipperBusy,
  clipperError = '',
  clipperNotice = '',
  onUpdateClipperConfig,
  onClipperAction,
  onToggleFloatingDock,
  onOpenDesktopTab,
}) {
  const preference = themeState?.preference || 'system'
  const fontSizes = themeState?.fontSizes || {}
  const canTheme = Boolean(onThemeChange)
  const [accent, setAccent] = useState(() => readSilingAccent())

  useEffect(() => {
    const onAccent = (e) => {
      const next = e?.detail?.accent
      if (next) setAccent(next)
      else setAccent(readSilingAccent())
    }
    window.addEventListener(SILING_ACCENT_EVENT, onAccent)
    return () => window.removeEventListener(SILING_ACCENT_EVENT, onAccent)
  }, [])

  const dockActive = Boolean(clipperStatus?.running && clipperStatus?.dockVisible)
  const dockDesired = Boolean(clipperStatus?.config?.showFloatingDock)
  const cfg = clipperStatus?.config || {}

  return (
    <>
      {clipperStatus && clipperStatus.supported !== false && (
        <section className="uaw-settings-card uaw-clipper-quick-card" data-settings-autostart>
          <div className="uaw-settings-card-head">
            <div className="uaw-settings-sec-header" style={{ flex: 1 }}>
              <div className="uaw-settings-sec-row">
                <strong>启动与自动运行（Siling 桌面应用）</strong>
                <span
                  className={
                    'uaw-settings-status ' +
                    (clipperStatus.running ? 'is-ready' : clipperStatus.appInstalled ? 'is-degraded' : 'is-unavailable')
                  }
                >
                  <span className="uaw-settings-status-dot" />
                  {clipperStatus.running
                    ? dockActive
                      ? '运行中 · 悬浮栏已开启'
                      : '运行中 · 后台就绪'
                    : clipperStatus.appInstalled
                      ? '已安装 · 未运行'
                      : '未构建'}
                </span>
              </div>
              <p>管理 macOS 开机自启、本地后端自动拉起与退出行为；实时持久化到 ~/.siling.json（macOS 桌面端按 ⌘, 亦可直达本设置中心）。</p>
            </div>
            <div className="uaw-clipper-quick-actions">
              <button
                type="button"
                className={dockActive ? 'uaw-mini-btn is-danger-soft' : 'uaw-btn-primary is-compact'}
                disabled={clipperBusy}
                data-clipper-quick-toggle=""
                onClick={() => onToggleFloatingDock?.(!dockActive)}
              >
                {clipperBusy ? '处理中…' : dockActive ? '关闭悬浮栏' : dockDesired && !clipperStatus.running ? '启动并显示' : '开启悬浮栏'}
              </button>
              <button type="button" className="uaw-mini-btn" onClick={onOpenDesktopTab}>
                桌宠与详细设置 →
              </button>
            </div>
          </div>

          {clipperError && (
            <div className="uaw-settings-alert is-error" role="alert" style={{ marginTop: 10 }}>
              {clipperError}
            </div>
          )}
          {clipperNotice && (
            <div className="uaw-settings-alert is-info" role="status" style={{ marginTop: 10 }}>
              {clipperNotice}
            </div>
          )}

          <div className="uaw-switch-list" style={{ marginTop: 12 }}>
            <SwitchControl
              label="登录 macOS 时自动启动 Siling"
              desc="注册当前用户 LaunchAgent（~/Library/LaunchAgents/com.siling.app.plist），开机自动就绪。"
              checked={Boolean(cfg.launchAtLogin)}
              disabled={clipperBusy}
              dataAttr="data-general-login-item-toggle"
              onChange={(next) => onUpdateClipperConfig?.({ launchAtLogin: next })}
            />
            <SwitchControl
              label="开机自启时静默后台运行"
              desc="仅在开机自启时在后台启动服务与菜单栏/桌宠，不弹出主窗口打扰；手动点击图标仍正常打开主窗口。"
              checked={cfg.launchAtLoginSilently !== false}
              disabled={clipperBusy || !cfg.launchAtLogin}
              dataAttr="data-general-login-silent-toggle"
              onChange={(next) => onUpdateClipperConfig?.({ launchAtLoginSilently: next })}
            />
            <SwitchControl
              label="打开 Siling 时自动启动本地后端（API 8787 + DSH）"
              desc="双击 /Applications/Siling.app 即可自动拉起全部本地服务，无需打开终端或运行脚本。"
              checked={cfg.autoStartWorkspace !== false}
              disabled={clipperBusy}
              dataAttr="data-general-autostart-backend-toggle"
              onChange={(next) => onUpdateClipperConfig?.({ autoStartWorkspace: next })}
            />
            <SwitchControl
              label="退出 Siling（⌘Q）时一并停止本地后端"
              desc="完全退出应用时同步关闭本地 API 与 DSH 释放全部内存（会议录音期间受保护不会中断）。"
              checked={cfg.stopBackendOnQuit !== false}
              disabled={clipperBusy}
              dataAttr="data-general-stop-on-quit-toggle"
              onChange={(next) => onUpdateClipperConfig?.({ stopBackendOnQuit: next })}
            />
          </div>
        </section>
      )}

      <section className="uaw-settings-card" data-settings-appearance>
        <div className="uaw-settings-sec-header">
          <div className="uaw-settings-sec-row">
            <strong>外观主题</strong>
            <span className="uaw-settings-pill">全工作区即时生效</span>
          </div>
          <p>切换浅色、深色或跟随系统外观，与 DeepSeek Harness 底层配色持久化同步。</p>
        </div>

        <div className="uaw-settings-theme-grid" role="group" aria-label="外观主题">
          {THEME_OPTIONS.map((opt) => {
            const active = preference === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                disabled={!canTheme}
                data-settings-theme={opt.id}
                className={'uaw-settings-theme-card' + (active ? ' is-active' : '')}
                onClick={() => onThemeChange?.(opt.id)}
              >
                <span className={`uaw-theme-swatch is-${opt.id}`} aria-hidden="true" />
                <span className="uaw-theme-label-row">
                  <strong>{opt.label}</strong>
                  {active && <CheckIcon size={12} strokeWidth={2.5} />}
                </span>
                <small>{opt.desc}</small>
              </button>
            )
          })}
        </div>

        <div className="siling-accent-block">
          <div className="siling-accent-head">
            <strong>主题点缀色</strong>
            <small>与 Siling 图标保持同源视觉语言</small>
          </div>
          <div className="siling-accent-grid" role="group" aria-label="主题点缀色">
            {ACCENT_OPTIONS.map((opt) => {
              const active = accent === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  data-settings-accent={opt.id}
                  className={'siling-accent-card' + (active ? ' is-active' : '')}
                  onClick={() => setAccent(applySilingAccent(opt.id))}
                >
                  <span className={`siling-accent-dot is-${opt.id}`} aria-hidden="true" />
                  <span className="siling-accent-copy">
                    <strong>
                      {opt.label}
                      {active && <CheckIcon size={12} strokeWidth={2.5} />}
                    </strong>
                    <small>{opt.desc}</small>
                  </span>
                </button>
              )
            })}
          </div>
        </div>

        {onFontSizeChange && (
          <div className="uaw-settings-font-row">
            {FONT_ROLE_META.map(({ role, label, min, max, fallback }) => {
              const value = Number(fontSizes[role]) || fallback
              return (
                <div key={role} className="uaw-font-stepper-item">
                  <span>{label}</span>
                  <div className="uaw-font-stepper">
                    <button
                      type="button"
                      className="uaw-mini-btn"
                      disabled={value <= min}
                      aria-label={`减小${label}`}
                      onClick={() => onFontSizeChange(role, Math.max(min, value - 1))}
                    >
                      −
                    </button>
                    <span className="uaw-font-val">{value}px</span>
                    <button
                      type="button"
                      className="uaw-mini-btn"
                      disabled={value >= max}
                      aria-label={`增大${label}`}
                      onClick={() => onFontSizeChange(role, Math.min(max, value + 1))}
                    >
                      ＋
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>
    </>
  )
}

export function AgentsWorkspaceSettingsPanel({
  providers = [],
  targets = [],
  targetRuntimes = {},
  defaultProviderId = '',
  hiddenWorkspaces = [],
  onDefaultProviderChange,
  onTargetsSaved,
  onSyncTarget,
  onGoDisplayTab,
}) {
  const runnable = providers.filter((p) => !p.capabilities?.readOnly && p.id !== 'chatgpt-web')
  const remoteTargets = targets.filter((t) => t.id !== 'local')

  return (
    <div className="uaw-settings-stack" data-workspace-specific-panel="agents">
      <section className="uaw-settings-card">
        <div className="uaw-settings-sec-header">
          <div className="uaw-settings-sec-row">
            <strong>默认新建会话 Agent 运行时</strong>
            <CpuIcon size={14} />
          </div>
          <p>在 Agent 工作台及各扩展工作区新建对话时默认选用的运行时，全局实时同步。</p>
        </div>

        {runnable.length === 0 ? (
          <div className="uaw-settings-empty is-compact">暂无可选运行时。</div>
        ) : (
          <div className="uaw-settings-radio-grid">
            {runnable.map((p) => {
              const active = defaultProviderId === p.id
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={'uaw-settings-radio-card' + (active ? ' is-active' : '')}
                  onClick={() => onDefaultProviderChange?.(p.id)}
                >
                  <div className="uaw-settings-radio-top">
                    <span className={'uaw-settings-radio-dot' + (active ? ' is-checked' : '')}>
                      {active && <CheckIcon size={10} strokeWidth={2.6} />}
                    </span>
                    <RuntimeMark providerId={p.id} size={14} />
                    <strong>{p.name}</strong>
                  </div>
                  <p>{p.protocol || p.id}</p>
                </button>
              )
            })}
          </div>
        )}
      </section>

      <section className="uaw-settings-card" data-settings-section="targets">
        <div className="uaw-settings-sec-header">
          <div className="uaw-settings-sec-row">
            <strong>远程服务器 CLI 目标管理</strong>
            <ServerIcon size={14} />
            <span className="uaw-settings-pill">{remoteTargets.length} 台远程</span>
          </div>
          <p>
            通过 OpenSSH 隧道接入远端服务器上的 Codex CLI 与 Antigravity CLI（也支持 Codex 原生 WebSocket）。凭据仅引用本地 SSH Config 或环境变量名，不保存明文密钥。
          </p>
        </div>
        <TargetsManagerPanel
          targets={targets}
          targetRuntimes={targetRuntimes}
          active
          onSaved={onTargetsSaved}
          onSyncTarget={onSyncTarget}
        />
      </section>

      {hiddenWorkspaces.length > 0 && (
        <section className="uaw-settings-card">
          <div className="uaw-settings-card-head">
            <div className="uaw-settings-sec-header">
              <strong>已隐藏的项目目录（{hiddenWorkspaces.length}）</strong>
              <p>可在「常规与外观」中随时一键恢复显示。</p>
            </div>
            <button type="button" className="uaw-mini-btn" onClick={onGoDisplayTab}>
              前往恢复 →
            </button>
          </div>
        </section>
      )}
    </div>
  )
}



export function LibraryWorkspaceSettingsPanel({
  clipConfig,
  clipModelSources = null,
  clipModelsLoading = false,
  meetingConfig,
  loading = false,
  saving = false,
  error = '',
  savedMsg = '',
  onSaveClipConfig,
  onLoadClipModels,
  onTestClipAutoBucket,
  onSaveMeetingConfig,
  onRefresh,
}) {
  const [engine, setEngine] = useState('doubao-flash')
  const [dualTrackMode, setDualTrackMode] = useState('energy-1x')
  const [trimSilence, setTrimSilence] = useState(true)
  const [defaultTarget, setDefaultTarget] = useState('journal')
  const [defaultGroup, setDefaultGroup] = useState('专题笔记')
  const [preferExternal, setPreferExternal] = useState(true)
  const [autoMigrate, setAutoMigrate] = useState(true)
  const [keepRawTracks, setKeepRawTracks] = useState(false)
  const [appKey, setAppKey] = useState('')
  const [accessKey, setAccessKey] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [resourceId, setResourceId] = useState('volc.bigasr.auc_turbo')
  const [endpoint, setEndpoint] = useState('')
  const [localModel, setLocalModel] = useState('small')
  const [localLanguage, setLocalLanguage] = useState('zh')
  const [customCommand, setCustomCommand] = useState('')

  useEffect(() => {
    if (!meetingConfig) return
    setEngine(meetingConfig.engine || 'doubao-flash')
    setDualTrackMode(meetingConfig.dualTrackMode || 'energy-1x')
    setTrimSilence(meetingConfig.trimSilence !== false)
    setDefaultTarget(meetingConfig.defaultTarget || 'journal')
    setDefaultGroup(meetingConfig.defaultGroup || '专题笔记')
    setPreferExternal(meetingConfig.preferExternalAudioArchive !== false)
    setAutoMigrate(meetingConfig.autoMigrateOnMount !== false)
    setKeepRawTracks(Boolean(meetingConfig.keepRawTracks))
    setResourceId(meetingConfig.doubao?.resourceId || 'volc.bigasr.auc_turbo')
    setEndpoint(meetingConfig.doubao?.endpoint || '')
    setLocalModel(meetingConfig.local?.model || 'small')
    setLocalLanguage(meetingConfig.local?.language ?? 'zh')
    setCustomCommand(meetingConfig.local?.customCommand || '')
  }, [meetingConfig])

  async function submitMeeting(e) {
    e.preventDefault()
    await onSaveMeetingConfig?.({
      engine,
      dualTrackMode,
      trimSilence,
      defaultTarget,
      defaultGroup,
      preferExternalAudioArchive: preferExternal,
      autoMigrateOnMount: autoMigrate,
      keepRawTracks,
      doubao: {
        ...(appKey.trim() ? { appKey: appKey.trim() } : {}),
        ...(accessKey.trim() ? { accessKey: accessKey.trim() } : {}),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        resourceId: resourceId.trim(),
        endpoint: endpoint.trim(),
      },
      local: {
        model: localModel,
        language: localLanguage,
        customCommand,
      },
    })
    setAppKey('')
    setAccessKey('')
    setApiKey('')
  }

  return (
    <div className="uaw-settings-stack" data-workspace-specific-panel="library">
      {error && (
        <div className="uaw-settings-alert is-error" role="alert">
          {error}
        </div>
      )}
      {savedMsg && (
        <div className="uaw-settings-alert is-info" role="status">
          {savedMsg}
        </div>
      )}

      {/* 1. Quick Clip Settings */}
      <section className="uaw-settings-card" data-settings-section="clip">
        <div className="uaw-settings-card-head">
          <div className="uaw-settings-sec-header">
            <div className="uaw-settings-sec-row">
              <strong>随手剪藏设置</strong>
              {clipConfig && (
                <span className={'uaw-settings-pill' + (clipConfig.enabled ? ' is-accent' : '')}>
                  {clipConfig.enabled ? '已开启' : '已关闭'}
                </span>
              )}
            </div>
            <p>控制 Library 顶栏的「随手剪藏」入口、内嵌 Agent 对话以及保存归档行为。</p>
          </div>
          <button type="button" className="uaw-mini-btn" disabled={loading || saving} onClick={onRefresh}>
            <RefreshIcon size={12} className={loading ? 'uaw-spin-svg' : ''} />
            <span>刷新</span>
          </button>
        </div>

        {!clipConfig ? (
          <div className="uaw-settings-empty is-compact">{loading ? '正在加载随手剪藏配置…' : '暂未读取到剪藏配置。'}</div>
        ) : (
          <div className="uaw-switch-list">
            <SwitchControl
              label="启用随手剪藏功能"
              desc="关闭后隐藏 Library 顶栏入口并暂停后端接收剪藏。"
              checked={clipConfig.enabled}
              disabled={saving}
              dataAttr="data-siling-clip-enabled"
              onChange={(enabled) => onSaveClipConfig?.({ enabled })}
            />
            <SwitchControl
              label="内嵌 Agent Chat（整理与提案）"
              desc="关闭后退化为极简纯收集篮 + 一键直接保存。"
              checked={clipConfig.agentEnabled}
              disabled={saving}
              onChange={(agentEnabled) => onSaveClipConfig?.({ agentEnabled })}
            />
            <SwitchControl
              label="保存后自动归档并开启新收集篮"
              desc="落盘后保留历史篮子记录，同时切出空白篮准备下一轮收集。"
              checked={clipConfig.autoClearAfterSave}
              disabled={saving}
              onChange={(autoClearAfterSave) => onSaveClipConfig?.({ autoClearAfterSave })}
            />
            <SwitchControl
              label="自动附带来源 App 与链接元信息"
              desc="在直存笔记中保留来源窗口标题、URL 与收集时间。"
              checked={clipConfig.preserveSourceMeta}
              disabled={saving}
              onChange={(preserveSourceMeta) => onSaveClipConfig?.({ preserveSourceMeta })}
            />
          </div>
        )}

        {clipConfig && (
          <div className="qc-ab-settings-divider">
            <div className="uaw-settings-sec-header">
              <div className="uaw-settings-sec-row">
                <strong>自动分桶与模型来源</strong>
                {clipConfig.autoBucket && (
                  <span className={'uaw-settings-pill' + (clipConfig.autoBucket.enabled ? ' is-accent' : '')}>
                    {clipConfig.autoBucket.enabled ? '已开启' : '未开启'}
                  </span>
                )}
              </div>
              <p>配置新剪藏自动分桶策略、使用的模型来源（DSH 内置 / OpenAI 兼容或 .env / AgentHub 运行时）与连接测试。规则和桶管理可在「随手剪藏 → 管理桶」中操作。</p>
            </div>
            <ClipAutoBucketSettingsSection
              autoBucket={clipConfig.autoBucket}
              modelSources={clipModelSources}
              modelsLoading={clipModelsLoading}
              saving={saving}
              onLoadModels={onLoadClipModels}
              onSaveAutoBucket={(autoBucket) => onSaveClipConfig?.({ autoBucket })}
              onTestConnection={onTestClipAutoBucket}
            />
          </div>
        )}
      </section>

      {/* 2. Meeting ASR & External Drive Archiving */}
      <section className="uaw-settings-card" data-settings-section="meeting">
        <div className="uaw-settings-sec-header">
          <div className="uaw-settings-sec-row">
            <strong>会议语音转写与外置盘归档</strong>
            {meetingConfig?.doubao && (
              <span className={'uaw-settings-pill' + (meetingConfig.doubao.configured ? ' is-accent' : '')}>
                {meetingConfig.doubao.configured
                  ? `豆包 API 已配置（${meetingConfig.doubao.authMode === 'app_access_key' ? 'App+Token' : 'API Key'}）`
                  : '豆包 API 未配置'}
              </span>
            )}
            {meetingConfig?.externalDrive && (
              <span className={'uaw-settings-pill' + (meetingConfig.externalDrive.available ? ' is-accent' : '')}>
                {meetingConfig.externalDrive.available
                  ? `外置盘已挂载：${meetingConfig.externalDrive.volumeName || '外置盘'}`
                  : meetingConfig.externalDrive.reason || '外置盘未挂载'}
              </span>
            )}
          </div>
          <p>
            统一配置豆包语音识别 API（密钥以 0600 权限保存在 <code>data/runtime/meetings/asr-config.json</code>，留空保持不变）、本地离线 Whisper 引擎及移动硬盘音频归档策略。
          </p>
          {meetingConfig?.externalDrive?.destination && (
            <p>
              外置归档根目录：<code>{meetingConfig.externalDrive.destination}/data/audio-archive/meetings/</code>
            </p>
          )}
        </div>

        {!meetingConfig ? (
          <div className="uaw-settings-empty is-compact">{loading ? '正在加载会议设置…' : '暂未读取到会议配置。'}</div>
        ) : (
          <form className="uaw-ws-form" onSubmit={submitMeeting}>
            <div className="uaw-ws-form-grid">
              <label className="uaw-ws-field">
                <span>默认转写引擎</span>
                <select value={engine} onChange={(e) => setEngine(e.target.value)}>
                  {MEETING_ENGINE_OPTIONS.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="uaw-ws-field">
                <span>双轨录音转写方式</span>
                <select value={dualTrackMode} onChange={(e) => setDualTrackMode(e.target.value)}>
                  <option value="energy-1x">1× 省费模式（推荐）</option>
                  <option value="separate-tracks">双轨分转模式（抗抢话）</option>
                </select>
              </label>
            </div>

            <div className="uaw-ws-form-grid">
              <label className="uaw-ws-field">
                <span>豆包 App Key {meetingConfig.doubao?.appKeyHint ? `(${meetingConfig.doubao.appKeyHint})` : ''}</span>
                <input
                  type="password"
                  autoComplete="off"
                  placeholder="留空保持不变"
                  value={appKey}
                  onChange={(e) => setAppKey(e.target.value)}
                />
              </label>
              <label className="uaw-ws-field">
                <span>豆包 Access Key {meetingConfig.doubao?.accessKeyHint ? `(${meetingConfig.doubao.accessKeyHint})` : ''}</span>
                <input
                  type="password"
                  autoComplete="off"
                  placeholder="留空保持不变"
                  value={accessKey}
                  onChange={(e) => setAccessKey(e.target.value)}
                />
              </label>
            </div>

            <div className="uaw-ws-form-grid">
              <label className="uaw-ws-field">
                <span>或单字段 X-Api-Key {meetingConfig.doubao?.apiKeyHint ? `(${meetingConfig.doubao.apiKeyHint})` : ''}</span>
                <input
                  type="password"
                  autoComplete="off"
                  placeholder="留空保持不变"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                />
              </label>
              <label className="uaw-ws-field">
                <span>Resource ID</span>
                <input value={resourceId} onChange={(e) => setResourceId(e.target.value)} placeholder="volc.bigasr.auc_turbo" />
              </label>
            </div>

            <label className="uaw-ws-field">
              <span>豆包 Endpoint URL（可选）</span>
              <input
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="https://openspeech.bytedance.com/..."
              />
            </label>

            {meetingConfig.local?.engines && Object.keys(meetingConfig.local.engines).length > 0 && (
              <div className="uaw-settings-sec-row" style={{ flexWrap: 'wrap', gap: 6 }}>
                <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }}>已检测本地离线引擎：</span>
                {Object.entries(meetingConfig.local.engines).map(([k, info]) => (
                  <span key={k} className={'uaw-settings-pill' + (info?.available ? ' is-accent' : '')}>
                    {info?.available ? '✓ ' : '✗ '}
                    {k}
                  </span>
                ))}
              </div>
            )}

            <div className="uaw-ws-form-grid">
              <label className="uaw-ws-field">
                <span>本地 Whisper 模型</span>
                <select value={localModel} onChange={(e) => setLocalModel(e.target.value)}>
                  {MEETING_LOCAL_MODELS.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </label>
              <label className="uaw-ws-field">
                <span>本地识别语言</span>
                <input value={localLanguage} onChange={(e) => setLocalLanguage(e.target.value)} placeholder="zh / en / auto" />
              </label>
            </div>

            <div className="uaw-ws-form-grid">
              <label className="uaw-ws-field">
                <span>默认纪要落点</span>
                <select value={defaultTarget} onChange={(e) => setDefaultTarget(e.target.value)}>
                  {MEETING_TARGET_OPTIONS.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="uaw-ws-field">
                <span>默认分类目录</span>
                <select value={defaultGroup} onChange={(e) => setDefaultGroup(e.target.value)}>
                  {MEETING_GROUP_OPTIONS.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="uaw-ws-field">
              <span>自定义本地 ASR 命令（可选，支持 {'{audio}'} 与 {'{output}'}）</span>
              <input
                value={customCommand}
                onChange={(e) => setCustomCommand(e.target.value)}
                placeholder="例如：python3 my_asr.py --input {audio} --out {output}"
              />
            </label>

            <div className="uaw-switch-list is-dense">
              <SwitchControl
                label="上传豆包 API 前自动裁剪 >3 秒长静音"
                checked={trimSilence}
                onChange={setTrimSilence}
              />
              <SwitchControl
                label="挂载移动硬盘时默认直接归档录音到外置盘"
                checked={preferExternal}
                onChange={setPreferExternal}
              />
              <SwitchControl
                label="插盘时自动校验并迁移本机待归档录音"
                checked={autoMigrate}
                onChange={setAutoMigrate}
              />
              <SwitchControl
                label="转写完成后保留原始分轨 WAV"
                checked={keepRawTracks}
                onChange={setKeepRawTracks}
              />
            </div>

            <div className="uaw-ws-form-foot">
              <button type="submit" className="uaw-btn-primary" disabled={saving}>
                {saving ? '保存中…' : '保存会议与归档设置'}
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  )
}



export function PersonalWorkspaceSettingsPanel({
  settings,
  loading = false,
  saving = false,
  error = '',
  savedMsg = '',
  onSave,
  onRefresh,
}) {
  const [baseCurrency, setBaseCurrency] = useState('CNY')
  const [dailyFocusLimit, setDailyFocusLimit] = useState(3)
  const [staleGoalDays, setStaleGoalDays] = useState(7)
  const [upcomingDays, setUpcomingDays] = useState(7)
  const [fxRates, setFxRates] = useState({})

  useEffect(() => {
    if (!settings) return
    setBaseCurrency(settings.baseCurrency || 'CNY')
    setDailyFocusLimit(Number(settings.dailyFocusLimit) || 3)
    setStaleGoalDays(Number(settings.staleGoalDays) || 7)
    setUpcomingDays(Number(settings.upcomingDays) || 7)
    setFxRates({ ...(settings.fxRates || {}) })
  }, [settings])

  async function submit(e) {
    e.preventDefault()
    const cleanFx = {}
    for (const [k, v] of Object.entries(fxRates)) {
      const n = Number(v)
      if (Number.isFinite(n) && n > 0) cleanFx[k] = n
    }
    await onSave?.({
      baseCurrency,
      dailyFocusLimit: Number(dailyFocusLimit) || 3,
      staleGoalDays: Number(staleGoalDays) || 7,
      upcomingDays: Number(upcomingDays) || 7,
      fxRates: cleanFx,
    })
  }

  return (
    <div className="uaw-settings-stack" data-workspace-specific-panel="personal">
      {error && (
        <div className="uaw-settings-alert is-error" role="alert">
          {error}
        </div>
      )}
      {savedMsg && (
        <div className="uaw-settings-alert is-info" role="status">
          {savedMsg}
        </div>
      )}

      <section className="uaw-settings-card">
        <div className="uaw-settings-card-head">
          <div className="uaw-settings-sec-header">
            <strong>个人管家偏好与汇率设置</strong>
            <p>配置今日聚焦建议数量、目标防偏航停滞阈值、订阅续费预警窗口与多币种折算汇率。</p>
          </div>
          <button type="button" className="uaw-mini-btn" disabled={loading || saving} onClick={onRefresh}>
            <RefreshIcon size={12} className={loading ? 'uaw-spin-svg' : ''} />
            <span>刷新</span>
          </button>
        </div>

        {!settings ? (
          <div className="uaw-settings-empty is-compact">{loading ? '正在加载个人管家设置…' : '暂未读取到个人管家配置。'}</div>
        ) : (
          <form className="uaw-ws-form" onSubmit={submit}>
            <div className="uaw-ws-form-grid">
              <label className="uaw-ws-field">
                <span>基准结算币种</span>
                <select value={baseCurrency} onChange={(e) => setBaseCurrency(e.target.value)}>
                  {Object.keys(fxRates).map((code) => (
                    <option key={code} value={code}>
                      {code}
                    </option>
                  ))}
                </select>
              </label>
              <label className="uaw-ws-field">
                <span>今日聚焦上限（1–8 项）</span>
                <input
                  type="number"
                  min={1}
                  max={8}
                  value={dailyFocusLimit}
                  onChange={(e) => setDailyFocusLimit(Number(e.target.value))}
                />
              </label>
            </div>

            <div className="uaw-ws-form-grid">
              <label className="uaw-ws-field">
                <span>目标停滞告警天数（2–60 天）</span>
                <input
                  type="number"
                  min={2}
                  max={60}
                  value={staleGoalDays}
                  onChange={(e) => setStaleGoalDays(Number(e.target.value))}
                />
              </label>
              <label className="uaw-ws-field">
                <span>近期续费提醒窗口（3–30 天）</span>
                <input
                  type="number"
                  min={3}
                  max={30}
                  value={upcomingDays}
                  onChange={(e) => setUpcomingDays(Number(e.target.value))}
                />
              </label>
            </div>

            <div className="uaw-settings-sec-header" style={{ marginTop: 6 }} data-settings-section="fx">
              <strong>多币种折算汇率（1 单位外币 = ? CNY）</strong>
            </div>
            <div className="uaw-ws-form-grid is-fx">
              {Object.entries(fxRates).map(([code, rate]) => (
                <label key={code} className="uaw-ws-field">
                  <span>{code}</span>
                  <input
                    type="number"
                    step="any"
                    min="0.0001"
                    value={rate}
                    onChange={(e) => setFxRates((prev) => ({ ...prev, [code]: e.target.value }))}
                  />
                </label>
              ))}
            </div>

            <div className="uaw-ws-form-foot">
              <button type="submit" className="uaw-btn-primary" disabled={saving} data-personal-settings-save="">
                {saving ? '保存中…' : '保存个人管家设置'}
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  )
}



export function MailWorkspaceSettingsPanel({
  accounts = [],
  presets = [],
  credentialBackend = 'keychain',
  initialMailEditor = null,
  openNonce = 0,
  loading = false,
  syncing = false,
  error = '',
  notice = '',
  onRefresh,
  onSyncAll,
  onSyncAccount,
  onAccountSaved,
  onAccountDeleted,
}) {
  const [editor, setEditor] = useState(() => initialMailEditor || null)

  useEffect(() => {
    setEditor(initialMailEditor || null)
  }, [initialMailEditor, openNonce])

  return (
    <div className="uaw-settings-stack" data-workspace-specific-panel="mail">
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

      {editor ? (
        <section className="uaw-settings-card" data-settings-section="mail-account-editor">
          <MailAccountEditor
            key={`${editor.account?.id || 'new'}:${editor.presetId || 'default'}:${openNonce}`}
            inline
            initialAccount={editor.account || null}
            initialPresetId={editor.presetId || 'gmail'}
            presets={presets}
            credentialBackend={credentialBackend}
            onCancel={() => setEditor(null)}
            onSaved={async (acc, opts) => {
              await onAccountSaved?.(acc, opts)
              setEditor(null)
            }}
            onDeleted={async (accId) => {
              await onAccountDeleted?.(accId)
              setEditor(null)
            }}
          />
        </section>
      ) : (
        <>
          <section className="uaw-settings-card">
            <div className="uaw-settings-card-head">
              <div className="uaw-settings-sec-header">
                <div className="uaw-settings-sec-row">
                  <strong>已接入邮箱账号</strong>
                  <span className="uaw-settings-pill">{accounts.length} 个账号</span>
                </div>
                <p>管理 Gmail / 学校邮箱 / QQ 邮箱 / 自定义 IMAP 账号与后台同步周期。</p>
              </div>
              <div className="uaw-clipper-quick-actions">
                <button type="button" className="uaw-mini-btn" disabled={loading || syncing} onClick={onRefresh}>
                  <RefreshIcon size={12} className={loading ? 'uaw-spin-svg' : ''} />
                  <span>刷新</span>
                </button>
                <button
                  type="button"
                  className="uaw-mini-btn"
                  disabled={syncing || accounts.length === 0}
                  onClick={onSyncAll}
                >
                  {syncing ? '同步中…' : '全部同步'}
                </button>
                <button
                  type="button"
                  className="uaw-btn-primary is-compact"
                  data-mail-add-account-btn=""
                  onClick={() => setEditor({ mode: 'add', account: null, presetId: 'gmail' })}
                >
                  ＋ 添加邮箱
                </button>
              </div>
            </div>

            {accounts.length === 0 ? (
              <div className="uaw-settings-empty is-compact">
                {loading ? '正在加载邮箱账号…' : '尚未接入任何邮箱账号，点击右上角「＋ 添加邮箱」即可快速配置。'}
              </div>
            ) : (
              <div className="uaw-settings-ws-list">
                {accounts.map((acc) => (
                  <div key={acc.id} className="uaw-settings-ws-row">
                    <span className="uaw-mail-acc-swatch" style={{ background: acc.color || '#3b82f6' }} aria-hidden="true" />
                    <div className="uaw-settings-ws-copy">
                      <strong>{acc.name || acc.label || acc.email}</strong>
                      <small>
                        {acc.email} · 每 {acc.syncIntervalSec || 180}s 同步
                        {acc.lastError ? ` · 错误: ${acc.lastError}` : acc.enabled === false ? ' · 已暂停' : ' · 正常'}
                      </small>
                    </div>
                    <div className="uaw-clipper-quick-actions">
                      <button
                        type="button"
                        className="uaw-mini-btn"
                        disabled={syncing}
                        onClick={() => onSyncAccount?.(acc.id)}
                      >
                        同步
                      </button>
                      <button
                        type="button"
                        className="uaw-mini-btn"
                        onClick={() => setEditor({ mode: 'edit', account: acc, presetId: acc.presetId || '' })}
                      >
                        配置
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="uaw-settings-card">
            <div className="uaw-settings-sec-header">
              <div className="uaw-settings-sec-row">
                <strong>隐私与安全边界</strong>
                <SparkleIcon size={13} />
              </div>
              <p>
                所有 HTML 邮件默认在严格沙箱 iframe 中渲染并拦截外部追踪像素；AI 工具仅允许创建草稿与分诊提案，绝不直接发信或永久删信。
              </p>
            </div>
          </section>
        </>
      )}
    </div>
  )
}

