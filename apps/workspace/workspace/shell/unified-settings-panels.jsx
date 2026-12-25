/**
 * Modular settings panels for the global Unified Settings Center:
 *  - Appearance & Font Size controls (bound live to DSH `ctx.theme`)
 *  - macOS Desktop Floating Assistant (`Siling`) one-stop control center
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
import { applySilingAccent, readSilingAccent, SILING_ACCENT_EVENT } from './siling-brand.jsx'
import {
  BUILTIN_SHORTCUT_GROUPS,
  SHORTCUT_ACTION_MAP,
  SHORTCUT_ACTIONS,
  SHORTCUT_GROUPS,
  canonicalHotKeyCombo,
  findHotKeyConflict,
  formatHotKeyBinding,
  isBindingSameAsDefault,
  parseKeyboardEventToHotKey,
  resolveEffectiveBinding,
  sanitizeHotKeyBindings,
} from './hotkey-bindings.mjs'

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

function SwitchControl({ checked, disabled = false, onChange, label, desc, dataAttr }) {
  return (
    <label className={'uaw-switch-row' + (disabled ? ' is-disabled' : '')}>
      <span className="uaw-switch-copy">
        <strong>{label}</strong>
        {desc ? <small>{desc}</small> : null}
      </span>
      <span className="uaw-switch-wrap">
        <input
          type="checkbox"
          className="uaw-switch-input"
          checked={Boolean(checked)}
          disabled={disabled}
          onChange={(e) => onChange?.(e.target.checked)}
          {...(dataAttr ? { [dataAttr]: '' } : {})}
        />
        <span className="uaw-switch-track" aria-hidden="true">
          <span className="uaw-switch-thumb" />
        </span>
      </span>
    </label>
  )
}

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

export function DesktopAssistantPanel({
  status,
  loading = false,
  busy = false,
  error = '',
  notice = '',
  onRefresh,
  onStart,
  onStop,
  onUpdateConfig,
  onAction,
  onBuild,
  onOpenShortcutsTab,
}) {
  const [refreshingPets, setRefreshingPets] = useState(false)
  const rawRestInterval =
    typeof status?.config?.petRestReminderIntervalMinutes === 'number' &&
    Number.isFinite(status.config.petRestReminderIntervalMinutes)
      ? Math.min(240, Math.max(1, Math.round(status.config.petRestReminderIntervalMinutes)))
      : 45
  const [restIntervalDraft, setRestIntervalDraft] = useState(String(rawRestInterval))
  useEffect(() => {
    setRestIntervalDraft(String(rawRestInterval))
  }, [rawRestInterval])

  const rawRestBreakDuration =
    typeof status?.config?.petRestBreakDurationMinutes === 'number' &&
    Number.isFinite(status.config.petRestBreakDurationMinutes)
      ? Math.min(60, Math.max(1, Math.round(status.config.petRestBreakDurationMinutes)))
      : 5
  const [restBreakDraft, setRestBreakDraft] = useState(String(rawRestBreakDuration))
  useEffect(() => {
    setRestBreakDraft(String(rawRestBreakDuration))
  }, [rawRestBreakDuration])

  if (loading && !status) {
    return <div className="uaw-settings-empty">正在检测 macOS 桌面悬浮助手状态…</div>
  }

  if (status && status.supported === false) {
    return (
      <section className="uaw-settings-card">
        <div className="uaw-settings-sec-header">
          <strong>当前平台不支持原生桌面悬浮助手</strong>
          <p>
            `Siling.app` 为 macOS 原生 Swift 应用（当前系统：{status.platform || 'unknown'}）。Web 端研究助手与随手剪藏功能仍可正常使用。
          </p>
        </div>
      </section>
    )
  }

  const st = status || {}
  const statusUnavailable = !status && Boolean(error)
  const cfg = st.config || {}
  const dockShown = Boolean(st.running && st.dockVisible)
  const isRecording = st.recordingState && st.recordingState !== 'idle'

  return (
    <div className="uaw-settings-stack" data-desktop-assistant-panel>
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
      {st.needsRebuild && (
        <div className="uaw-settings-alert is-warn" role="status">
          <span>
            {st.running && !st.supportsLiveControl ? (
              <>
                当前运行中的 <code>Siling.app</code> 为旧版本，暂不支持从网页实时热切换悬浮栏。点击右侧按钮即可升级。
              </>
            ) : st.running ? (
              <>
                检测到 <code>apps/desktop-macos</code> 源码已有更新，当前运行的 <code>Siling.app</code> 仍为旧构建。点击右侧按钮即可重新编译并重启。
              </>
            ) : (
              <>
                检测到 <code>apps/desktop-macos</code> 源码已有更新，已安装的 <code>Siling.app</code> 为旧构建。点击右侧按钮即可重新编译并启动。
              </>
            )}
          </span>
          {st.canBuild && (
            <button type="button" className="uaw-mini-btn is-primary" disabled={busy} onClick={() => onBuild?.()}>
              {busy ? '构建中…' : st.running ? '重新构建并重启' : '重新构建并启动'}
            </button>
          )}
        </div>
      )}

      {/* Hero Status + One-Stop Primary Controls */}
      <section className="uaw-settings-card">
        <div className="uaw-settings-card-head">
          <div className="uaw-settings-sec-header">
            <div className="uaw-settings-sec-row">
              <strong>Siling 桌面应用与悬浮助手</strong>
              <span
                className={
                  'uaw-settings-status ' +
                  (st.running ? (dockShown ? 'is-ready' : 'is-degraded') : 'is-unavailable')
                }
              >
                <span className="uaw-settings-status-dot" />
                {statusUnavailable
                  ? '工作台服务暂不可达'
                  : loading && !status
                    ? '检测中…'
                    : st.running
                      ? dockShown
                        ? '运行中 · 悬浮栏已显示'
                        : '运行中 · 悬浮栏已隐藏'
                      : st.appInstalled
                        ? '未运行'
                        : '尚未构建'}
              </span>
            </div>
            <p>
              原生非抢焦桌面悬浮栏（会议双轨系统+麦克风录音、会中打标记、跨软件划词与剪贴板收集），在这里即可完成启停、显隐、配置与构建。
            </p>
          </div>
          <button
            type="button"
            className="uaw-mini-btn"
            disabled={loading || busy}
            onClick={() => onRefresh?.()}
          >
            <RefreshIcon size={12} className={loading ? 'uaw-spin-svg' : ''} />
            <span>刷新</span>
          </button>
        </div>

        <div className="uaw-settings-kpi-grid">
          <div className="uaw-settings-kpi">
            <span>进程状态</span>
            <strong>{statusUnavailable ? '未知（连接中断）' : st.running ? `PID ${st.pid || '—'}` : '已停止'}</strong>
          </div>
          <div className="uaw-settings-kpi">
            <span>桌面悬浮栏</span>
            <strong>{statusUnavailable ? '—' : dockShown ? '显示中' : '已隐藏'}</strong>
          </div>
          <div className="uaw-settings-kpi">
            <span>绑定工作台端口</span>
            <strong>{st.port || st.dshPort || 3081}</strong>
          </div>
          <div className="uaw-settings-kpi">
            <span>辅助功能权限</span>
            <strong>
              {st.accessibilityTrusted === true
                ? '已授权 ✓'
                : st.accessibilityTrusted === false
                  ? '未授权'
                  : '启动后检测'}
            </strong>
          </div>
        </div>

        <div className="uaw-clipper-action-bar">
          {!st.appInstalled && st.canBuild ? (
            <button
              type="button"
              className="uaw-btn-primary"
              disabled={busy}
              data-clipper-build-btn=""
              onClick={() => onBuild?.({ showFloatingDock: true })}
            >
              {busy ? '正在编译构建…' : '一键构建并启动悬浮助手'}
            </button>
          ) : !st.running ? (
            <button
              type="button"
              className="uaw-btn-primary"
              disabled={busy}
              data-clipper-start-btn=""
              onClick={() => onStart?.({ showFloatingDock: true, buildIfMissing: true })}
            >
              {busy ? '启动中…' : '启动桌面悬浮助手'}
            </button>
          ) : (
            <button
              type="button"
              className="uaw-btn-secondary"
              disabled={busy || isRecording}
              title={isRecording ? '正在会议录音中，请先停止录音' : '完全退出 Siling 进程'}
              data-clipper-stop-btn=""
              onClick={() => onStop?.()}
            >
              {busy ? '处理中…' : isRecording ? '录音中（受保护）' : '退出悬浮助手'}
            </button>
          )}

          <button
            type="button"
            className="uaw-btn-secondary"
            disabled={busy || (!st.appInstalled && !st.running)}
            data-clipper-workspace-win-btn=""
            title="在系统 WebKit 原生 Mac 窗口中打开完整工作台（复用当前轻量 Host，不额外启动 Electron）"
            onClick={() => onAction?.(st.workspaceWindowVisible ? 'closeWorkspace' : 'openWorkspace')}
          >
            {st.workspaceWindowVisible ? '隐藏原生 Mac 主窗口' : '打开原生 Mac 主窗口'}
          </button>

          <button
            type="button"
            className="uaw-btn-secondary"
            disabled={busy || (!st.appInstalled && !st.running)}
            data-clipper-panel-btn=""
            onClick={() => onAction?.(st.panelVisible ? 'closePanel' : 'openPanel')}
          >
            {st.panelVisible ? '隐藏独立剪藏浮窗' : '临时打开独立剪藏浮窗'}
          </button>

          {st.running && st.supportsLiveControl && (
            <button
              type="button"
              className="uaw-mini-btn"
              disabled={busy}
              data-clipper-test-mail-btn=""
              title="在桌面悬浮栏立即预览一条新邮件提醒"
              onClick={() => onAction?.('testMailNotice')}
            >
              测试新邮件提醒
            </button>
          )}

          {st.canBuild && st.appInstalled && (
            <button
              type="button"
              className="uaw-mini-btn"
              disabled={busy || isRecording}
              title="重新编译 apps/desktop-macos 并重启应用"
              onClick={() => onBuild?.()}
            >
              {busy ? '构建中…' : '重新构建并重启'}
            </button>
          )}
        </div>
      </section>

      {/* Desktop Companion Pet (Codex V2 Spec) */}
      <section className="uaw-settings-card" data-clipper-pet-section>
        <div className="uaw-settings-card-head">
          <div className="uaw-settings-sec-header">
            <div className="uaw-settings-sec-row">
              <strong>桌面伙伴宠物（参考 Codex Pets V2）</strong>
              <span className={'uaw-settings-pill' + (cfg.petEnabled !== false ? ' is-accent' : '')}>
                {cfg.petEnabled !== false
                  ? st.activePet?.displayName || cfg.petId || '乐正绫'
                  : '极简胶囊模式'}
              </span>
            </div>
            <p>
              透明无边框桌面伙伴，支持 Codex V2 16 方向视线跟踪、拖动奔跑、Agent 运行/待审批/待查看/出错实时联动，并自动识别{' '}
              <code>~/.siling-pets</code> 与 <code>~/.codex/pets</code> 自定义宠物包。
            </p>
          </div>
          <div className="uaw-clipper-quick-actions">
            <button
              type="button"
              className="uaw-mini-btn"
              disabled={busy || refreshingPets}
              onClick={async () => {
                setRefreshingPets(true)
                try {
                  await onAction?.('refreshPets')
                } finally {
                  setRefreshingPets(false)
                }
              }}
            >
              <RefreshIcon size={12} className={refreshingPets ? 'uaw-spin-svg' : ''} />
              <span>{refreshingPets ? '刷新中' : '刷新宠物'}</span>
            </button>
            <button
              type="button"
              className="uaw-mini-btn"
              disabled={busy}
              onClick={() => onAction?.('openPetsFolder')}
            >
              打开宠物目录 ↗
            </button>
          </div>
        </div>

        <div className="uaw-switch-list">
          <SwitchControl
            label="启用桌面宠物形象（默认：乐正绫）"
            desc="开启后悬浮栏收起时仅保留干净的透明桌面伙伴，悬停浮现轻量快捷栏，短按展开完整磨砂玻璃工具栏。"
            checked={cfg.petEnabled !== false}
            disabled={busy}
            dataAttr="data-clipper-pet-toggle"
            onChange={(next) => onUpdateConfig?.({ petEnabled: next })}
          />
          <SwitchControl
            label="16 方向视线跟随鼠标"
            desc="待机时眼睛与头部按 Codex V2 16 方向平滑注视鼠标，静止后自动回到呼吸待机循环。"
            checked={cfg.petFollowCursor !== false}
            disabled={busy || cfg.petEnabled === false}
            dataAttr="data-clipper-pet-gaze-toggle"
            onChange={(next) => onUpdateConfig?.({ petFollowCursor: next })}
          />
          <SwitchControl
            label="桌面自由巡逻（偶发左右走动）"
            desc="收起且空闲时偶尔在当前水平位置附近小幅漫步；悬停、拖动或工作时自动停驻不打扰。"
            checked={Boolean(cfg.petRoamEnabled)}
            disabled={busy || cfg.petEnabled === false}
            dataAttr="data-clipper-pet-roam-toggle"
            onChange={(next) => onUpdateConfig?.({ petRoamEnabled: next })}
          />
          <SwitchControl
            label="拖到屏幕边缘自动吸附"
            desc="将桌宠拖至屏幕左/右边缘时自动贴边吸附腾出桌面空间，向外拖出即可回到桌面。"
            checked={cfg.petEdgeSnapEnabled !== false}
            disabled={busy || cfg.petEnabled === false}
            dataAttr="data-clipper-pet-edge-snap-toggle"
            onChange={(next) => onUpdateConfig?.({ petEdgeSnapEnabled: next })}
          />
          <SwitchControl
            label="空闲偶发趣味动作"
            desc="收起且空闲待机时偶尔自发表演唱跳、弹释天电吉他、写歌或给粉丝写信。"
            checked={cfg.petIdleActionsEnabled !== false}
            disabled={busy || cfg.petEnabled === false}
            dataAttr="data-clipper-pet-idle-actions-toggle"
            onChange={(next) => onUpdateConfig?.({ petIdleActionsEnabled: next })}
          />
          <SwitchControl
            label="定时提醒休息（傲娇督促 / 温柔端茶）"
            desc={(() => {
              const base =
                '支持直接在桌宠悬浮窗点击计时器图标设置倒计时与切换提醒风格，点击提醒气泡即可确认并重置；离开电脑超过 5 分钟自动重置计时。'
              if (
                st.running &&
                cfg.petEnabled !== false &&
                cfg.petRestReminderEnabled !== false &&
                typeof st.petRestReminderRemainingSeconds === 'number'
              ) {
                const remText =
                  st.petRestReminderRemainingSeconds < 60
                    ? '不足 1 分钟'
                    : `约 ${Math.ceil(st.petRestReminderRemainingSeconds / 60)} 分钟`
                return `${base} 距下次提醒：${remText}。`
              }
              return base
            })()}
            checked={cfg.petRestReminderEnabled !== false}
            disabled={busy || cfg.petEnabled === false}
            dataAttr="data-clipper-pet-rest-reminder-toggle"
            onChange={(next) => onUpdateConfig?.({ petRestReminderEnabled: next })}
          />
        </div>

        <div className="uaw-settings-inline-field" data-clipper-pet-rest-interval-row>
          <div className="uaw-switch-copy">
            <strong>休息提醒间隔</strong>
            <small>支持常用预设或自定义 1–240 分钟，也可在桌面悬浮窗点击 ⏱ 随时修改倒计时。</small>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="uaw-settings-seg-bar is-compact" role="group" aria-label="休息提醒预设间隔">
              {[15, 30, 45, 60, 90].map((mins) => (
                <button
                  key={mins}
                  type="button"
                  className={'uaw-settings-seg-btn' + (rawRestInterval === mins ? ' is-active' : '')}
                  disabled={busy || cfg.petEnabled === false || cfg.petRestReminderEnabled === false}
                  data-clipper-pet-rest-preset={mins}
                  onClick={() =>
                    onUpdateConfig?.({ petRestReminderEnabled: true, petRestReminderIntervalMinutes: mins })
                  }
                >
                  {mins} 分
                </button>
              ))}
            </div>
            <label
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--text-secondary)' }}
            >
              <input
                type="number"
                min={1}
                max={240}
                step={1}
                value={restIntervalDraft}
                disabled={busy || cfg.petEnabled === false || cfg.petRestReminderEnabled === false}
                data-clipper-pet-rest-input=""
                aria-label="自定义休息提醒间隔（分钟）"
                style={{
                  width: 58,
                  height: 26,
                  padding: '0 6px',
                  borderRadius: 6,
                  border: '1px solid var(--border-subtle)',
                  background: 'var(--bg-surface)',
                  color: 'var(--text-primary)',
                  fontSize: 12,
                  textAlign: 'right',
                }}
                onChange={(e) => setRestIntervalDraft(e.target.value)}
                onBlur={() => {
                  const n = Math.round(Number(restIntervalDraft))
                  if (!Number.isFinite(n) || n < 1) {
                    setRestIntervalDraft(String(rawRestInterval))
                    return
                  }
                  const clamped = Math.min(240, Math.max(1, n))
                  setRestIntervalDraft(String(clamped))
                  if (clamped !== rawRestInterval) {
                    onUpdateConfig?.({ petRestReminderEnabled: true, petRestReminderIntervalMinutes: clamped })
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur()
                  }
                }}
              />
              <span>分钟</span>
            </label>
            {st.running && st.supportsLiveControl && cfg.petEnabled !== false && cfg.petRestReminderEnabled !== false && (
              <button
                type="button"
                className="uaw-mini-btn"
                disabled={busy}
                data-clipper-pet-rest-reset=""
                onClick={() => onAction?.('petReaction', { reaction: 'rest-reminder-reset' })}
              >
                重置计时
              </button>
            )}
          </div>
        </div>

        <div className="uaw-settings-inline-field" data-clipper-pet-rest-style-row>
          <div className="uaw-switch-copy">
            <strong>休息提醒风格</strong>
            <small>「傲娇督促」鼓着脸指着你催休息，「温柔端茶」端热茶温柔提醒，「随机轮换」交替触发。</small>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="uaw-settings-seg-bar is-compact" role="group" aria-label="休息提醒风格">
              {[
                { id: 'tsundere', label: '傲娇督促' },
                { id: 'gentle', label: '温柔端茶' },
                { id: 'random', label: '随机轮换' },
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={'uaw-settings-seg-btn' + ((cfg.petRestReminderStyle || 'random') === opt.id ? ' is-active' : '')}
                  disabled={busy || cfg.petEnabled === false || cfg.petRestReminderEnabled === false}
                  data-clipper-pet-rest-style={opt.id}
                  onClick={() => onUpdateConfig?.({ petRestReminderStyle: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {st.running && st.supportsLiveControl && cfg.petEnabled !== false && (
              <>
                <button
                  type="button"
                  className="uaw-mini-btn"
                  disabled={busy}
                  data-clipper-pet-rest-preview=""
                  onClick={() => onAction?.('petReaction', { reaction: 'rest-reminder-preview' })}
                >
                  立即试看
                </button>
                <button
                  type="button"
                  className="uaw-mini-btn"
                  disabled={busy}
                  data-clipper-pet-rest-aggressive-preview=""
                  onClick={() => onAction?.('petReaction', { reaction: 'rest-reminder-aggressive-preview' })}
                >
                  试看居中弹窗
                </button>
                <button
                  type="button"
                  className="uaw-mini-btn"
                  disabled={busy}
                  data-clipper-pet-rest-drawer=""
                  onClick={() => onAction?.('petReaction', { reaction: 'rest-reminder-drawer' })}
                >
                  悬浮窗倒计时
                </button>
              </>
            )}
          </div>
        </div>

        <div className="uaw-settings-inline-field" data-clipper-pet-rest-mode-row>
          <div className="uaw-switch-copy">
            <strong>提醒模式（轻量气泡 / 居中督促）</strong>
            <small>「居中督促」到点时桌宠会经跑跳动画来到桌面中央并放大聚焦，执行指定动作同时展开居中置顶的休息倒计时弹窗（不遮挡周围桌面点击）。</small>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="uaw-settings-seg-bar is-compact" role="group" aria-label="休息提醒模式">
              {[
                { id: 'bubble', label: '轻量气泡' },
                { id: 'aggressive', label: '居中督促' },
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={'uaw-settings-seg-btn' + ((cfg.petRestReminderMode || 'bubble') === opt.id ? ' is-active' : '')}
                  disabled={busy || cfg.petEnabled === false || cfg.petRestReminderEnabled === false}
                  data-clipper-pet-rest-mode={opt.id}
                  onClick={() => onUpdateConfig?.({ petRestReminderMode: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {st.running && st.supportsLiveControl && st.petRestBreakActive && (
              <button
                type="button"
                className="uaw-mini-btn"
                disabled={busy}
                data-clipper-pet-rest-dismiss=""
                onClick={() => onAction?.('petReaction', { reaction: 'rest-reminder-dismiss' })}
              >
                结束当前居中休息
              </button>
            )}
          </div>
        </div>

        <div className="uaw-settings-inline-field" data-clipper-pet-rest-break-row>
          <div className="uaw-switch-copy">
            <strong>居中休息时长 & 抵达动作</strong>
            <small>设置居中弹窗默认倒计时（1–60 分钟，默认 5 分钟），并可指定桌宠来到中央后执行的提醒动作。</small>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="uaw-settings-seg-bar is-compact" role="group" aria-label="居中休息预设时长">
              {[1, 3, 5, 10, 15].map((mins) => (
                <button
                  key={mins}
                  type="button"
                  className={'uaw-settings-seg-btn' + (rawRestBreakDuration === mins ? ' is-active' : '')}
                  disabled={busy || cfg.petEnabled === false || cfg.petRestReminderEnabled === false}
                  data-clipper-pet-rest-break-preset={mins}
                  onClick={() => onUpdateConfig?.({ petRestBreakDurationMinutes: mins })}
                >
                  {mins} 分
                </button>
              ))}
            </div>
            <label
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--text-secondary)' }}
            >
              <input
                type="number"
                min={1}
                max={60}
                step={1}
                value={restBreakDraft}
                disabled={busy || cfg.petEnabled === false || cfg.petRestReminderEnabled === false}
                data-clipper-pet-rest-break-input=""
                aria-label="自定义居中休息时长（分钟）"
                style={{
                  width: 52,
                  height: 26,
                  padding: '0 6px',
                  borderRadius: 6,
                  border: '1px solid var(--border-subtle)',
                  background: 'var(--bg-surface)',
                  color: 'var(--text-primary)',
                  fontSize: 12,
                  textAlign: 'right',
                }}
                onChange={(e) => setRestBreakDraft(e.target.value)}
                onBlur={() => {
                  const n = Math.round(Number(restBreakDraft))
                  if (!Number.isFinite(n) || n < 1) {
                    setRestBreakDraft(String(rawRestBreakDuration))
                    return
                  }
                  const clamped = Math.min(60, Math.max(1, n))
                  setRestBreakDraft(String(clamped))
                  if (clamped !== rawRestBreakDuration) {
                    onUpdateConfig?.({ petRestBreakDurationMinutes: clamped })
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur()
                  }
                }}
              />
              <span>分钟</span>
            </label>
            <select
              aria-label="居中提醒动作"
              data-clipper-pet-rest-action-select=""
              disabled={busy || cfg.petEnabled === false || cfg.petRestReminderEnabled === false}
              value={cfg.petRestAggressiveAction || 'auto'}
              onChange={(e) => onUpdateConfig?.({ petRestAggressiveAction: e.target.value })}
              style={{
                height: 26,
                padding: '0 8px',
                borderRadius: 6,
                border: '1px solid var(--border-subtle)',
                background: 'var(--bg-surface)',
                color: 'var(--text-primary)',
                fontSize: 12,
              }}
            >
              <option value="auto">跟随提醒风格（傲娇 / 温柔 / 随机）</option>
              {(() => {
                const activePet =
                  st.activePet ||
                  (Array.isArray(st.availablePets) ? st.availablePets.find((p) => p.id === (cfg.petId || 'yuezheng-ling')) : null)
                const extras = Array.isArray(activePet?.extraActions)
                  ? activePet.extraActions.filter((a) => !a.dockEdge || a.dockEdge === 'none')
                  : []
                return extras.map((act) => (
                  <option key={act.id} value={act.id}>
                    {act.label || act.id}
                  </option>
                ))
              })()}
              <option value="waving">挥手打招呼</option>
              <option value="jumping">开心跳</option>
            </select>
          </div>
        </div>

        <div className="uaw-settings-inline-field">
          <div className="uaw-switch-copy">
            <strong>宠物尺寸</strong>
            <small>按 192×208 原生比例缩放，「标准」对应 Retina 1:1 清晰度。</small>
          </div>
          <div className="uaw-settings-seg-bar is-compact" role="group" aria-label="宠物尺寸">
            {[
              { id: 'small', label: '小巧' },
              { id: 'medium', label: '标准' },
              { id: 'large', label: '较大' },
            ].map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={'uaw-settings-seg-btn' + ((cfg.petSize || 'medium') === opt.id ? ' is-active' : '')}
                disabled={busy || cfg.petEnabled === false}
                data-clipper-pet-size={opt.id}
                onClick={() => onUpdateConfig?.({ petSize: opt.id })}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {Array.isArray(st.availablePets) && st.availablePets.length > 0 && (
          <div className="uaw-settings-radio-grid" style={{ marginTop: 10 }}>
            {st.availablePets.map((pet) => {
              const active = cfg.petEnabled !== false && (cfg.petId || 'yuezheng-ling') === pet.id
              const sourceTag =
                pet.source === 'codex' ? 'Codex 宠物' : pet.source === 'userLibrary' ? '自定义' : '内置'
              return (
                <button
                  key={pet.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={busy}
                  data-clipper-pet-option={pet.id}
                  className={'uaw-settings-radio-card' + (active ? ' is-active' : '')}
                  onClick={() => onUpdateConfig?.({ petEnabled: true, petId: pet.id })}
                >
                  <div className="uaw-settings-radio-top">
                    <span className={'uaw-settings-radio-dot' + (active ? ' is-checked' : '')}>
                      {active && <CheckIcon size={10} strokeWidth={2.6} />}
                    </span>
                    <strong>{pet.displayName || pet.id}</strong>
                    <span className="uaw-settings-pill" style={{ marginLeft: 'auto' }}>
                      {sourceTag} · V{pet.spriteVersionNumber || 1}
                    </span>
                  </div>
                  <p>{pet.description || 'Codex 兼容精灵表桌面宠物'}</p>
                </button>
              )
            })}
          </div>
        )}

        {st.running && st.supportsLiveControl && cfg.petEnabled !== false && (() => {
          const activePetObj = st.activePet || (Array.isArray(st.availablePets) ? st.availablePets.find((p) => p.id === (cfg.petId || 'yuezheng-ling')) : null)
          const extraInteractive = Array.isArray(activePetObj?.extraActions)
            ? activePetObj.extraActions.filter((a) => !a.dockEdge || a.dockEdge === 'none')
            : []
          const canDock = Boolean(activePetObj?.supportsEdgeDock)
          return (
            <>
              {(extraInteractive.length > 0 || canDock) && (
                <div className="uaw-clipper-action-bar" style={{ marginTop: 10 }}>
                  {extraInteractive.map((act) => (
                    <button
                      key={act.id}
                      type="button"
                      className="uaw-mini-btn"
                      disabled={busy}
                      data-clipper-pet-reaction={act.id}
                      onClick={() => onAction?.('petReaction', { reaction: act.id })}
                    >
                      {act.label || act.id}
                    </button>
                  ))}
                  {canDock && (
                    <>
                      <button
                        type="button"
                        className="uaw-mini-btn"
                        disabled={busy}
                        data-clipper-pet-reaction="dock-left"
                        onClick={() => onAction?.('petReaction', { reaction: 'dock-left' })}
                      >
                        吸附左边缘
                      </button>
                      <button
                        type="button"
                        className="uaw-mini-btn"
                        disabled={busy}
                        data-clipper-pet-reaction="dock-right"
                        onClick={() => onAction?.('petReaction', { reaction: 'dock-right' })}
                      >
                        吸附右边缘
                      </button>
                      <button
                        type="button"
                        className="uaw-mini-btn"
                        disabled={busy}
                        data-clipper-pet-reaction="undock"
                        onClick={() => onAction?.('petReaction', { reaction: 'undock' })}
                      >
                        回到桌面
                      </button>
                    </>
                  )}
                </div>
              )}
              <div className="uaw-clipper-action-bar" style={{ marginTop: 8 }}>
                {[
                  { id: 'waving', label: '打招呼' },
                  { id: 'jumping', label: '跳一下' },
                  { id: 'running', label: '预览：工作中' },
                  { id: 'waiting', label: '预览：待确认' },
                  { id: 'review', label: '预览：待查看' },
                  { id: 'failed', label: '预览：出错' },
                ].map((act) => (
                  <button
                    key={act.id}
                    type="button"
                    className="uaw-mini-btn"
                    disabled={busy}
                    data-clipper-pet-reaction={act.id}
                    onClick={() => onAction?.('petReaction', { reaction: act.id })}
                  >
                    {act.label}
                  </button>
                ))}
              </div>
            </>
          )
        })()}
      </section>

      {/* Primary Switches */}
      <section className="uaw-settings-card">
        <div className="uaw-settings-sec-header">
          <strong>Mac 客户端启动与行为控制</strong>
          <p>所有桌面客户端偏好均已统一收口至此，实时双向同步并持久化到 <code>~/.siling.json</code>。</p>
        </div>

        <div className="uaw-switch-list">
          <SwitchControl
            label="登录 macOS 时自动启动 Siling"
            desc="写入用户 LaunchAgent（~/Library/LaunchAgents/com.siling.app.plist），开机自动就绪。"
            checked={Boolean(cfg.launchAtLogin)}
            disabled={busy}
            dataAttr="data-clipper-login-item-toggle"
            onChange={(next) => onUpdateConfig?.({ launchAtLogin: next })}
          />
          <SwitchControl
            label="开机自启时静默后台运行"
            desc="仅在开机自启时后台启动服务与菜单栏/桌宠，不弹出主窗口打扰；手动点开应用仍会直接显示主窗口。"
            checked={cfg.launchAtLoginSilently !== false}
            disabled={busy || !cfg.launchAtLogin}
            dataAttr="data-clipper-login-silent-toggle"
            onChange={(next) => onUpdateConfig?.({ launchAtLoginSilently: next })}
          />
          <SwitchControl
            label="打开 Siling 时自动启动本地后端（API 8787 + DSH）"
            desc="直接双击 /Applications/Siling.app 即可自动拉起全部本地服务，无需打开终端或启动脚本。"
            checked={cfg.autoStartWorkspace !== false}
            disabled={busy}
            dataAttr="data-clipper-autostart-backend-toggle"
            onChange={(next) => onUpdateConfig?.({ autoStartWorkspace: next })}
          />
          <SwitchControl
            label="退出 Siling（⌘Q）时一并停止本地后端"
            desc="退出桌面应用时同步关闭 API 与 DSH 进程释放全部内存（会议录音期间受保护不会中断）。"
            checked={cfg.stopBackendOnQuit !== false}
            disabled={busy}
            dataAttr="data-clipper-stop-on-quit-toggle"
            onChange={(next) => onUpdateConfig?.({ stopBackendOnQuit: next })}
          />
          <SwitchControl
            label="关闭主窗口（⌘W）时休眠释放 WebKit 内存"
            desc="关闭后默认隐藏保留热状态（<10ms 瞬开）；开启后每次 ⌘W 会释放页面内存，重开时自动重连。"
            checked={Boolean(cfg.hibernateOnWindowClose)}
            disabled={busy}
            dataAttr="data-clipper-hibernate-close-toggle"
            onChange={(next) => onUpdateConfig?.({ hibernateOnWindowClose: next })}
          />
          <SwitchControl
            label="显示桌面悬浮栏（录音 + 划词 + 邮件提醒）"
            desc="开启后在桌面显示可拖动/可收起的悬浮胶囊；若助手未运行将自动启动并显示。"
            checked={st.running ? dockShown : Boolean(cfg.showFloatingDock)}
            disabled={busy}
            dataAttr="data-clipper-dock-toggle"
            onChange={(next) => onUpdateConfig?.({ showFloatingDock: next })}
          />
          <SwitchControl
            label="悬浮栏新邮件提醒与未读角标"
            desc="收到新邮件时在桌面悬浮栏实时弹出轻量提醒条并显示未读角标，点击直达对应邮件。"
            checked={cfg.mailNotificationsEnabled !== false}
            disabled={busy}
            dataAttr="data-clipper-mail-notify-toggle"
            onChange={(next) => onUpdateConfig?.({ mailNotificationsEnabled: next })}
          />
          <SwitchControl
            label="随工作台启动自动拉起桌面悬浮助手"
            desc="通过「启动 Siling.command」或 launch.py 启动工作台时自动在后台启动 Siling。"
            checked={cfg.autoLaunchOnWorkspaceStart !== false}
            disabled={busy}
            dataAttr="data-clipper-autolaunch-toggle"
            onChange={(next) => onUpdateConfig?.({ autoLaunchOnWorkspaceStart: next })}
          />
          <SwitchControl
            label="跟随 DeepSeek Harness 自动退出"
            desc="关闭工作台后端后自动退出悬浮助手（会议录音期间受保护不会中断）；关闭此项则独立常驻。"
            checked={Boolean(cfg.followDshLifecycle)}
            disabled={busy}
            onChange={(next) => onUpdateConfig?.({ followDshLifecycle: next })}
          />
          <SwitchControl
            label="启用剪藏全局快捷键（默认 ⌥C / ⌥V / ⌥X / ⌥S / ⌥N）"
            desc="关闭后仅通过桌面悬浮栏或菜单栏按钮操作；单个快捷键可在左侧「快捷键」页查看、修改或删除。"
            checked={cfg.hotkeysEnabled !== false}
            disabled={busy}
            onChange={(next) => onUpdateConfig?.({ hotkeysEnabled: next })}
          />
          {onOpenShortcutsTab && (
            <div className="uaw-settings-inline-field">
              <div className="uaw-switch-copy">
                <strong>管理全部全局与面板快捷键</strong>
                <small>查看所有快捷键说明、录制新组合键、删除不需要的快捷键或恢复默认（⌘X×2 已移除）。</small>
              </div>
              <button
                type="button"
                className="uaw-mini-btn"
                data-clipper-open-shortcuts=""
                onClick={() => onOpenShortcutsTab()}
              >
                打开快捷键设置 →
              </button>
            </div>
          )}
          <SwitchControl
            label="独立剪藏悬浮窗置顶显示"
            desc="使用独立跨全屏剪藏浮窗时保持在普通窗口上方。"
            checked={cfg.alwaysOnTop !== false}
            disabled={busy}
            onChange={(next) => onUpdateConfig?.({ alwaysOnTop: next })}
          />
        </div>

        <div className="uaw-settings-inline-field">
          <div className="uaw-switch-copy">
            <strong>工作台唤出方式</strong>
            <small>
              选择启动工作台、点击桌宠/邮件提醒或按下 ⌥X 时使用原生 Mac 窗口（系统 WebKit，独立 Dock 图标且复用当前轻量 Host）、默认浏览器还是独立剪藏浮窗。
            </small>
          </div>
          <div className="uaw-settings-seg-bar is-compact" role="group" aria-label="唤出方式">
            <button
              type="button"
              className={'uaw-settings-seg-btn' + ((cfg.openMode || 'native') === 'native' ? ' is-active' : '')}
              disabled={busy}
              data-clipper-open-mode="native"
              onClick={() => onUpdateConfig?.({ openMode: 'native' })}
            >
              原生 Mac 窗口
            </button>
            <button
              type="button"
              className={'uaw-settings-seg-btn' + (cfg.openMode === 'web' ? ' is-active' : '')}
              disabled={busy}
              data-clipper-open-mode="web"
              onClick={() => onUpdateConfig?.({ openMode: 'web' })}
            >
              浏览器 Web 工作台
            </button>
            <button
              type="button"
              className={'uaw-settings-seg-btn' + (cfg.openMode === 'panel' ? ' is-active' : '')}
              disabled={busy}
              data-clipper-open-mode="panel"
              onClick={() => onUpdateConfig?.({ openMode: 'panel' })}
            >
              独立轻量悬浮窗
            </button>
          </div>
        </div>

        <div className="uaw-settings-inline-field">
          <div className="uaw-switch-copy">
            <strong>连接工作台端口</strong>
            <small>日常使用选 3081（主工作台）；并行调试 Git Worktree 时可临时切换至 3082。</small>
          </div>
          <div className="uaw-settings-seg-bar is-compact" role="group" aria-label="连接工作台端口">
            {[
              { port: 3081, label: '3081（主工作台）' },
              { port: 3082, label: '3082（工作树）' },
            ].map((opt) => {
              const curPort = Number(st.port || cfg.port || 3081)
              const active = curPort === opt.port
              return (
                <button
                  key={opt.port}
                  type="button"
                  className={'uaw-settings-seg-btn' + (active ? ' is-active' : '')}
                  disabled={busy}
                  data-clipper-port={opt.port}
                  onClick={() => onUpdateConfig?.({ port: opt.port })}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>
        </div>
      </section>

      {/* Quick Launcher & Clipboard History */}
      <section className="uaw-settings-card">
        <div className="uaw-settings-sec-header">
          <div className="uaw-settings-sec-row">
            <strong>快捷启动器与剪贴板历史（⌥Space / ⌥A）</strong>
            <span className="uaw-pill-badge">
              {st.running ? `${st.indexedAppCount || 0} 应用 · ${st.clipboardHistoryCount || 0} 剪贴板` : '纯原生零延迟'}
            </span>
          </div>
          <p>
            融合应用检索（支持中英文与拼音首字母）、macOS Spotlight 本地文件检索与后台剪贴板历史（文本/链接/图片/文件）；在面板内可按 ⌘↩ 送入随手剪藏、⌥↩ 问随心聊。
          </p>
        </div>

        <div className="uaw-settings-switch-list">
          <SwitchControl
            label="启用快捷启动器全局热键（⌥Space 启动器 / ⌥A 剪贴板历史）"
            desc="纯原生磨砂玻璃面板，无需等待后端服务即可毫秒级呼出；桌面悬浮栏也提供「检索」入口。"
            checked={cfg.launcherEnabled !== false}
            disabled={busy}
            dataAttr="data-clipper-launcher-toggle"
            onChange={(next) => onUpdateConfig?.({ launcherEnabled: next })}
          />
          <SwitchControl
            label="开启后台剪贴板历史记录"
            desc="自动跳过 1Password / 钥匙串等密码管理器隐藏内容，并与划词剪藏（⌥C / ⌥S）自动去重。"
            checked={cfg.clipboardHistoryEnabled !== false}
            disabled={busy}
            dataAttr="data-clipper-clipboard-history-toggle"
            onChange={(next) => onUpdateConfig?.({ clipboardHistoryEnabled: next })}
          />
          <SwitchControl
            label="剪贴板历史回车自动粘贴回原应用"
            desc="需辅助功能权限；未授权时自动降级为复制回剪贴板，支持 ⇧↩ 纯文本粘贴。"
            checked={cfg.clipboardAutoPaste !== false}
            disabled={busy || cfg.clipboardHistoryEnabled === false}
            dataAttr="data-clipper-clipboard-autopaste-toggle"
            onChange={(next) => onUpdateConfig?.({ clipboardAutoPaste: next })}
          />
        </div>

        <div className="uaw-settings-inline-field">
          <div className="uaw-switch-copy">
            <strong>启动面板呼出位置</strong>
            <small>默认热键呼出时在当前屏幕居中偏上，点击悬浮栏/桌宠按钮时贴近悬浮伙伴展开。</small>
          </div>
          <div className="uaw-settings-seg-bar is-compact" role="group" aria-label="启动面板呼出位置">
            {[
              ['auto', '智能自适应'],
              ['center', '始终居中'],
              ['dock', '贴近悬浮栏'],
            ].map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={'uaw-settings-seg-btn' + ((cfg.launcherAnchorMode || 'auto') === mode ? ' is-active' : '')}
                disabled={busy}
                data-clipper-launcher-anchor={mode}
                onClick={() => onUpdateConfig?.({ launcherAnchorMode: mode })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="uaw-settings-inline-field">
          <div className="uaw-switch-copy">
            <strong>剪贴板保留条数（置顶条目永不清理）</strong>
            <small>
              数据以 0o600 权限本地存储在 Data/data/runtime/clipboard/，默认保留 {cfg.clipboardHistoryRetentionDays || 30} 天。
            </small>
          </div>
          <div className="uaw-settings-seg-bar is-compact" role="group" aria-label="剪贴板保留条数">
            {[100, 200, 500].map((limit) => (
              <button
                key={limit}
                type="button"
                className={'uaw-settings-seg-btn' + (Number(cfg.clipboardHistoryMaxItems || 200) === limit ? ' is-active' : '')}
                disabled={busy}
                data-clipper-clipboard-max={limit}
                onClick={() => onUpdateConfig?.({ clipboardHistoryMaxItems: limit })}
              >
                {limit} 条
              </button>
            ))}
          </div>
        </div>

        <div className="uaw-clipper-action-bar">
          <button
            type="button"
            className="uaw-mini-btn"
            disabled={busy}
            onClick={() => onAction?.('openLauncher')}
          >
            打开启动面板（⌥Space）
          </button>
          <button
            type="button"
            className="uaw-mini-btn"
            disabled={busy}
            onClick={() => onAction?.('openClipboardHistory')}
          >
            打开剪贴板历史（⌥A）
          </button>
          <button
            type="button"
            className="uaw-mini-btn"
            disabled={busy || !st.running}
            onClick={() => onAction?.('clearClipboardHistory')}
          >
            清空非置顶历史
          </button>
        </div>
      </section>

      {/* Low-Latency Screenshot & Snipaste-Style Pinning */}
      <section className="uaw-settings-card">
        <div className="uaw-settings-sec-header">
          <div className="uaw-settings-sec-row">
            <strong>视觉上游 · 框选截屏与贴图置顶（F1 / F3）</strong>
            <span className="uaw-pill-badge">
              {st.running
                ? `${st.pinnedImagesCount || 0} 张置顶贴图 · ${st.screenRecordingTrusted ? '屏幕录制已授权' : '待授屏幕录制'}`
                : 'ScreenCaptureKit 原生低延迟'}
            </span>
          </div>
          <p>
            按 F1 毫秒级冻结屏幕并自动识别窗口、UI 元素与画面区块（悬停时 Tab/滚轮切换层级），截屏成功后自动写入剪贴板，编辑态可直接按 F3 立即贴出，或一键直问随心聊、收入随手剪藏；全局按 F3 将剪贴板最新一条图片或文本置顶贴图（支持滚轮缩放 / ⌥+滚轮调透明度 / 双击关闭贴图）。
          </p>
        </div>

        <div className="uaw-settings-switch-list">
          <SwitchControl
            label="启用截屏与贴图全局热键（F1 框选截屏 / F3 贴图置顶）"
            desc="基于 macOS ScreenCaptureKit 硬件加速定格与内存零拷贝裁剪，贴图置顶延迟低于 5ms。"
            checked={cfg.screenshotHotkeysEnabled !== false}
            disabled={busy}
            dataAttr="data-clipper-screenshot-toggle"
            onChange={(next) => onUpdateConfig?.({ screenshotHotkeysEnabled: next })}
          />
          <SwitchControl
            label="自动识别窗口、UI 控件与画面区块"
            desc="融合窗口层级、增强型辅助功能树（支持 Chrome/Electron 深入探测）、纯像素边缘区块与双极性 Vision 轮廓，悬停时可用 Tab 或滚轮切换层级。"
            checked={cfg.screenshotAutoDetectElements !== false}
            disabled={busy || cfg.screenshotHotkeysEnabled === false}
            dataAttr="data-clipper-screenshot-autodetect-toggle"
            onChange={(next) => onUpdateConfig?.({ screenshotAutoDetectElements: next })}
          />
        </div>

        <div className="uaw-clipper-action-bar">
          <button
            type="button"
            className="uaw-mini-btn"
            disabled={busy || !st.running}
            onClick={() => onAction?.('startScreenshot')}
          >
            立即框选截屏（F1）
          </button>
          <button
            type="button"
            className="uaw-mini-btn"
            disabled={busy || !st.running}
            onClick={() => onAction?.('pinClipboard')}
          >
            贴图置顶剪贴板（F3）
          </button>
          <button
            type="button"
            className="uaw-mini-btn"
            disabled={busy || !st.running || !(st.pinnedImagesCount > 0)}
            onClick={() => onAction?.('closeAllPins')}
          >
            关闭全部贴图{st.pinnedImagesCount > 0 ? ` (${st.pinnedImagesCount})` : ''}
          </button>
          {st.running && !st.screenRecordingTrusted && (
            <button
              type="button"
              className="uaw-mini-btn"
              disabled={busy}
              onClick={() => onAction?.('openScreenRecordingSettings')}
            >
              授权屏幕录制 ↗
            </button>
          )}
        </div>
      </section>

      {/* Backend Services, Permissions & Diagnostics */}
      <section className="uaw-settings-card" data-settings-section="services">
        <div className="uaw-settings-card-head">
          <div className="uaw-settings-sec-header">
            <div className="uaw-settings-sec-row">
              <strong>后台服务与系统权限</strong>
              <ShieldIcon size={14} />
            </div>
            <p>
              管理本地 Library API (8787) 与工作台后端进程，以及「辅助功能 / 屏幕与系统音频录制」权限与签名缓存。
            </p>
          </div>
          <button
            type="button"
            className="uaw-mini-btn"
            disabled={loading || busy}
            onClick={() => onRefresh?.()}
          >
            <RefreshIcon size={12} className={loading ? 'uaw-spin-svg' : ''} />
            <span>刷新状态</span>
          </button>
        </div>

        <div className="uaw-settings-meta-lines">
          <div>
            <span>Library API</span>
            <strong>
              {st.apiRunning === true
                ? `运行中 ✓（127.0.0.1:${st.apiPort || 8787}）`
                : st.apiRunning === false
                  ? `未运行（127.0.0.1:${st.apiPort || 8787}）`
                  : `127.0.0.1:${st.apiPort || 8787}`}
            </strong>
          </div>
          <div>
            <span>DSH 工作台后端</span>
            <strong>
              {st.dshRunning === false
                ? `未运行（127.0.0.1:${st.port || st.dshPort || 3081}）`
                : `运行中 ✓（127.0.0.1:${st.port || st.dshPort || 3081}）`}
            </strong>
          </div>
          <div>
            <span>辅助功能权限</span>
            <strong>
              {st.accessibilityTrusted === true
                ? '已授权 ✓（⌥C / ⌥S 划词与自动粘贴可用）'
                : st.accessibilityTrusted === false
                  ? '未授权（剪贴板与主窗口仍可正常使用）'
                  : '启动桌面应用后检测'}
            </strong>
          </div>
          <div>
            <span>开机自启状态</span>
            <code>
              {cfg.launchAtLogin
                ? st.loginItemTarget
                  ? `已启用 → ${st.loginItemTarget}`
                  : '已启用（~/Library/LaunchAgents/com.siling.app.plist）'
                : '未开启'}
            </code>
          </div>
          {st.bundlePath && (
            <div>
              <span>应用包路径</span>
              <code>{st.bundlePath}</code>
            </div>
          )}
          {st.configPath && (
            <div>
              <span>配置文件</span>
              <code>{st.configPath}</code>
            </div>
          )}
          {st.hotkeyStatus && (
            <div>
              <span>快捷键状态</span>
              <span>{st.hotkeyStatus}</span>
            </div>
          )}
        </div>

        <div className="uaw-clipper-action-bar">
          {st.running && st.supportsLiveControl && (
            <>
              <button
                type="button"
                className="uaw-mini-btn"
                disabled={busy || isRecording}
                data-clipper-restart-services=""
                title={isRecording ? '正在会议录音中，请先停止录音' : '重新启动本地 Library API 与工作台后端'}
                onClick={() => onAction?.('restartServices')}
              >
                启动 / 重启全部后端服务
              </button>
              <button
                type="button"
                className="uaw-mini-btn is-danger-soft"
                disabled={busy || isRecording}
                data-clipper-stop-services=""
                title={isRecording ? '正在会议录音中，请先停止录音' : '停止本地 Library API 与工作台后端进程'}
                onClick={() => onAction?.('stopServices')}
              >
                停止全部后端服务
              </button>
            </>
          )}
          <button
            type="button"
            className="uaw-mini-btn"
            disabled={busy}
            data-clipper-open-log=""
            onClick={() => onAction?.('openLog')}
          >
            查看启动日志
          </button>
        </div>

        <div className="uaw-clipper-action-bar">
          <button
            type="button"
            className="uaw-mini-btn"
            disabled={busy}
            onClick={() => onAction?.('openAccessibilitySettings')}
          >
            打开「辅助功能」权限设置 ↗
          </button>
          {st.running && st.supportsLiveControl && (
            <button
              type="button"
              className="uaw-mini-btn"
              disabled={busy}
              data-clipper-reset-ax=""
              onClick={() => onAction?.('resetAccessibility')}
            >
              重置旧签名缓存
            </button>
          )}
          <button
            type="button"
            className="uaw-mini-btn"
            disabled={busy}
            onClick={() => onAction?.('openAudioSettings')}
          >
            打开「系统音频 / 麦克风」设置 ↗
          </button>
          <button
            type="button"
            className="uaw-mini-btn"
            disabled={busy || (!st.appInstalled && !st.running)}
            data-clipper-reveal-app=""
            onClick={() => onAction?.('revealApp')}
          >
            在访达显示 App
          </button>
        </div>

        <p className="uaw-settings-hint" style={{ margin: 0 }}>
          提示：若希望今后重新编译更新 <code>Siling.app</code> 后不再需要重新勾选辅助功能权限，可在「钥匙串访问 → 证书助理 → 创建证书」创建一个名为 “Siling Local” 的自签名「代码签名」证书，<code>build_app.sh</code> 会自动识别并使用。
        </p>
      </section>
    </div>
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
  meetingConfig,
  loading = false,
  saving = false,
  error = '',
  savedMsg = '',
  onSaveClipConfig,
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

export function ShortcutsSettingsPanel({
  status,
  loading = false,
  busy = false,
  error = '',
  notice = '',
  onRefresh,
  onUpdateConfig,
  onAction,
  onOpenDshShortcuts,
}) {
  const [recordingId, setRecordingId] = useState('')
  const [recordError, setRecordError] = useState('')
  const [pendingConflict, setPendingConflict] = useState(null)

  const st = status || {}
  const cfg = st.config || {}
  const savedOverrides = sanitizeHotKeyBindings(cfg.hotkeyBindings || {})
  const liveStatuses = st.hotkeyStatuses && typeof st.hotkeyStatuses === 'object' ? st.hotkeyStatuses : {}
  const supported = st.supported !== false

  const applyOverrides = async (nextOverrides) => {
    setRecordError('')
    setPendingConflict(null)
    await onUpdateConfig?.({ hotkeyBindings: sanitizeHotKeyBindings(nextOverrides) })
  }

  useEffect(() => {
    if (!recordingId) return undefined
    const handleKeyDown = (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (typeof e.stopImmediatePropagation === 'function') {
        e.stopImmediatePropagation()
      }
      if (e.repeat) return
      const parsed = parseKeyboardEventToHotKey(e)
      if (parsed.kind === 'ignore') return
      if (parsed.kind === 'cancel') {
        setRecordingId('')
        setRecordError('')
        setPendingConflict(null)
        return
      }
      if (parsed.kind === 'error') {
        setRecordError(parsed.message)
        return
      }
      const nextBinding = parsed.binding
      const action = SHORTCUT_ACTION_MAP.get(recordingId)
      if (!action) {
        setRecordingId('')
        return
      }
      const conflictAction = findHotKeyConflict(recordingId, nextBinding, savedOverrides)
      if (conflictAction) {
        setRecordError('')
        setPendingConflict({
          targetId: recordingId,
          targetLabel: action.label,
          conflictId: conflictAction.id,
          conflictLabel: conflictAction.label,
          binding: nextBinding,
        })
        return
      }
      const nextMap = { ...savedOverrides }
      if (canonicalHotKeyCombo(nextBinding) === canonicalHotKeyCombo(action.defaultBinding)) {
        delete nextMap[recordingId]
      } else {
        nextMap[recordingId] = nextBinding
      }
      setRecordingId('')
      void applyOverrides(nextMap)
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [recordingId, savedOverrides])

  const handleDelete = (actionId) => {
    setRecordingId('')
    const nextMap = {
      ...savedOverrides,
      [actionId]: { key: '', modifiers: [], disabled: true },
    }
    void applyOverrides(nextMap)
  }

  const handleResetOne = (actionId) => {
    setRecordingId('')
    const nextMap = { ...savedOverrides }
    delete nextMap[actionId]
    void applyOverrides(nextMap)
  }

  const handleReplaceConflict = () => {
    if (!pendingConflict) return
    const { targetId, conflictId, binding } = pendingConflict
    const action = SHORTCUT_ACTION_MAP.get(targetId)
    const nextMap = { ...savedOverrides }
    nextMap[conflictId] = { key: '', modifiers: [], disabled: true }
    if (action && canonicalHotKeyCombo(binding) === canonicalHotKeyCombo(action.defaultBinding)) {
      delete nextMap[targetId]
    } else {
      nextMap[targetId] = binding
    }
    setRecordingId('')
    void applyOverrides(nextMap)
  }

  const summary = SHORTCUT_ACTIONS.reduce(
    (acc, action) => {
      const group = SHORTCUT_GROUPS.find((g) => g.id === action.group)
      const groupOn = group ? cfg[group.toggleKey] !== false : true
      const effective = resolveEffectiveBinding(action.id, savedOverrides)
      const isDefault = isBindingSameAsDefault(action.id, savedOverrides)
      const live = liveStatuses[action.id]
      if (effective.disabled) acc.disabled += 1
      else if (groupOn && (!live || live.active)) acc.active += 1
      if (!isDefault) acc.custom += 1
      if (live?.registrationFailed) acc.conflicts += 1
      return acc
    },
    { active: 0, custom: 0, disabled: 0, conflicts: 0 },
  )

  const hasAnyOverride = Object.keys(savedOverrides).length > 0

  return (
    <div className="uaw-settings-stack" data-shortcuts-settings-panel="">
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
      {!supported && (
        <div className="uaw-settings-alert is-warn" role="status">
          当前平台不支持注册 macOS 全局快捷键；下方仍保留内置快捷键速查与配置说明。
        </div>
      )}
      {supported && !st.running && !loading && (
        <div className="uaw-settings-alert is-warn" role="status">
          Siling 桌面应用当前未运行；此处修改与删除仍会保存到 <code>~/.siling.json</code>，下次启动后自动生效。
        </div>
      )}
      {recordError && (
        <div className="uaw-settings-alert is-error" role="alert" data-shortcut-error="">
          <span>{recordError}</span>
          <button
            type="button"
            className="uaw-mini-btn"
            onClick={() => setRecordError('')}
          >
            知道了
          </button>
        </div>
      )}
      {pendingConflict && (
        <div className="uaw-settings-alert is-warn" role="alert" data-shortcut-conflict="">
          <span>
            <kbd className="uaw-shortcut-kbd">{formatHotKeyBinding(pendingConflict.binding)}</kbd> 当前已被「
            <strong>{pendingConflict.conflictLabel}</strong>」使用。是否解绑对方并改绑到「
            <strong>{pendingConflict.targetLabel}</strong>」？
          </span>
          <div className="uaw-clipper-quick-actions">
            <button
              type="button"
              className="uaw-mini-btn is-primary"
              data-shortcut-conflict-replace=""
              disabled={busy}
              onClick={handleReplaceConflict}
            >
              替换冲突并绑定
            </button>
            <button
              type="button"
              className="uaw-mini-btn"
              onClick={() => {
                setPendingConflict(null)
                setRecordingId('')
              }}
            >
              取消
            </button>
          </div>
        </div>
      )}

      <section className="uaw-settings-card">
        <div className="uaw-settings-card-head">
          <div className="uaw-settings-sec-header">
            <div className="uaw-settings-sec-row">
              <strong>全局快捷键总览与管理</strong>
              <span className="uaw-settings-pill is-accent">生效 {summary.active}</span>
              {summary.custom > 0 && <span className="uaw-settings-pill">已改 {summary.custom}</span>}
              {summary.disabled > 0 && <span className="uaw-settings-pill">已删除 {summary.disabled}</span>}
              {summary.conflicts > 0 && <span className="uaw-settings-pill is-danger">注册失败 {summary.conflicts}</span>}
            </div>
            <p>
              点击「修改」后直接按下新组合键即可保存（按 Esc 取消录制）；点击「删除」可彻底解除该快捷键。原易误触的 <code>⌘X×2</code> 双击快捷键已移除，全部修改实时写入 <code>~/.siling.json</code>。
            </p>
          </div>
          <div className="uaw-clipper-quick-actions">
            {hasAnyOverride && (
              <button
                type="button"
                className="uaw-mini-btn"
                disabled={busy || !supported}
                data-shortcut-reset-all=""
                onClick={() => {
                  setRecordingId('')
                  void applyOverrides({})
                }}
              >
                全部恢复默认
              </button>
            )}
            <button
              type="button"
              className="uaw-mini-btn"
              disabled={loading || busy}
              onClick={() => onRefresh?.()}
            >
              <RefreshIcon size={12} className={loading ? 'uaw-spin-svg' : ''} />
              <span>刷新</span>
            </button>
          </div>
        </div>
        {st.running && (st.accessibilityTrusted === false || st.screenRecordingTrusted === false) && (
          <div className="uaw-clipper-action-bar">
            {st.accessibilityTrusted === false && (
              <button
                type="button"
                className="uaw-mini-btn"
                disabled={busy}
                onClick={() => onAction?.('openAccessibilitySettings')}
              >
                授权「辅助功能」（解锁划词 / 自动粘贴）↗
              </button>
            )}
            {st.screenRecordingTrusted === false && (
              <button
                type="button"
                className="uaw-mini-btn"
                disabled={busy}
                onClick={() => onAction?.('openScreenRecordingSettings')}
              >
                授权「屏幕录制」（解锁框选截屏）↗
              </button>
            )}
          </div>
        )}
      </section>

      {SHORTCUT_GROUPS.map((group) => {
        const groupEnabled = cfg[group.toggleKey] !== false
        const actions = SHORTCUT_ACTIONS.filter((a) => a.group === group.id)
        return (
          <section key={group.id} className="uaw-settings-card" data-shortcut-group={group.id}>
            <div className="uaw-settings-card-head">
              <div className="uaw-settings-sec-header">
                <strong>{group.title}</strong>
                <p>{group.desc}</p>
              </div>
              <label className="uaw-switch-wrap" title={`启用或暂停「${group.title}」分组热键`}>
                <input
                  type="checkbox"
                  className="uaw-switch-input"
                  checked={groupEnabled}
                  disabled={busy || !supported}
                  data-shortcut-group-toggle={group.id}
                  onChange={(e) => onUpdateConfig?.({ [group.toggleKey]: e.target.checked })}
                />
                <span className="uaw-switch-track" aria-hidden="true">
                  <span className="uaw-switch-thumb" />
                </span>
              </label>
            </div>

            <div className="uaw-shortcut-list">
              {actions.map((action) => {
                const effective = resolveEffectiveBinding(action.id, savedOverrides)
                const isDefault = isBindingSameAsDefault(action.id, savedOverrides)
                const isRecording = recordingId === action.id
                const live = liveStatuses[action.id]
                const conflictOwner = live?.conflictWith ? SHORTCUT_ACTION_MAP.get(live.conflictWith) : null

                let statusBadge = null
                if (effective.disabled) {
                  statusBadge = <span className="uaw-shortcut-badge is-muted">已删除</span>
                } else if (!groupEnabled) {
                  statusBadge = <span className="uaw-shortcut-badge is-muted">分组已暂停</span>
                } else if (live?.registrationFailed) {
                  statusBadge = (
                    <span className="uaw-shortcut-badge is-danger">
                      {conflictOwner ? `与「${conflictOwner.label}」冲突` : '注册失败（可能被系统占用）'}
                    </span>
                  )
                } else if (st.running && live?.active) {
                  statusBadge = <span className="uaw-shortcut-badge is-ok">生效中</span>
                }

                const permBadge =
                  action.permission === 'accessibility'
                    ? st.running && st.accessibilityTrusted === false
                      ? '待授辅助功能'
                      : '需辅助功能'
                    : action.permission === 'accessibility_optional'
                      ? '部分需辅助功能'
                      : action.permission === 'screen_recording'
                        ? st.running && st.screenRecordingTrusted === false
                          ? '待授屏幕录制'
                          : '需屏幕录制'
                        : ''

                return (
                  <div
                    key={action.id}
                    className={'uaw-shortcut-row' + (isRecording ? ' is-recording' : '') + (effective.disabled ? ' is-disabled' : '')}
                    data-shortcut-row={action.id}
                  >
                    <div className="uaw-shortcut-info">
                      <div className="uaw-shortcut-title-row">
                        <strong>{action.label}</strong>
                        {!isDefault && !effective.disabled && <span className="uaw-shortcut-badge is-custom">已自定义</span>}
                        {statusBadge}
                        {permBadge && <span className="uaw-shortcut-badge is-perm">{permBadge}</span>}
                      </div>
                      <small>
                        {action.desc}
                        {!isDefault ? `（默认：${formatHotKeyBinding(action.defaultBinding)}）` : ''}
                      </small>
                    </div>

                    <div className="uaw-shortcut-controls">
                      {isRecording ? (
                        <button
                          type="button"
                          className="uaw-shortcut-key-btn is-recording"
                          data-shortcut-recording={action.id}
                          onClick={() => {
                            setRecordingId('')
                            setRecordError('')
                            setPendingConflict(null)
                          }}
                        >
                          请按新快捷键…（Esc 取消）
                        </button>
                      ) : (
                        <kbd
                          className={'uaw-shortcut-kbd' + (effective.disabled ? ' is-empty' : '')}
                          data-shortcut-value={action.id}
                        >
                          {formatHotKeyBinding(effective)}
                        </kbd>
                      )}

                      <button
                        type="button"
                        className="uaw-mini-btn"
                        disabled={busy || !supported}
                        data-shortcut-edit={action.id}
                        onClick={() => {
                          setRecordError('')
                          setPendingConflict(null)
                          setRecordingId(isRecording ? '' : action.id)
                        }}
                      >
                        {isRecording ? '取消' : '修改'}
                      </button>

                      {!effective.disabled && (
                        <button
                          type="button"
                          className="uaw-mini-btn is-danger-soft"
                          disabled={busy || !supported}
                          data-shortcut-delete={action.id}
                          title="删除并解绑此快捷键"
                          onClick={() => handleDelete(action.id)}
                        >
                          删除
                        </button>
                      )}

                      {!isDefault && (
                        <button
                          type="button"
                          className="uaw-mini-btn"
                          disabled={busy || !supported}
                          data-shortcut-reset={action.id}
                          title={`恢复为默认 ${formatHotKeyBinding(action.defaultBinding)}`}
                          onClick={() => handleResetOne(action.id)}
                        >
                          恢复默认
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        )
      })}

      {/* Read-only Built-in Panel & App Shortcuts Reference */}
      <section className="uaw-settings-card" data-shortcut-builtins="">
        <div className="uaw-settings-card-head">
          <div className="uaw-settings-sec-header">
            <strong>应用内与面板快捷键（固定内置，仅速查）</strong>
            <p>以下快捷键仅在对应窗口或浮窗获得焦点时生效，不会全局抢占其他软件；DSH 底层编辑器快捷键可点击右侧跳转。</p>
          </div>
          {onOpenDshShortcuts && (
            <button
              type="button"
              className="uaw-mini-btn"
              data-shortcut-open-dsh=""
              onClick={() => onOpenDshShortcuts()}
            >
              DSH 底层快捷键 →
            </button>
          )}
        </div>

        <div className="uaw-shortcut-builtin-grid">
          {BUILTIN_SHORTCUT_GROUPS.map((group) => (
            <div key={group.id} className="uaw-shortcut-builtin-card">
              <strong>{group.title}</strong>
              <small className="uaw-shortcut-builtin-desc">{group.desc}</small>
              <ul className="uaw-shortcut-builtin-list">
                {group.items.map((item) => (
                  <li key={`${group.id}-${item.keys}`}>
                    <kbd className="uaw-shortcut-kbd is-compact">{item.keys}</kbd>
                    <span>{item.label}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}
