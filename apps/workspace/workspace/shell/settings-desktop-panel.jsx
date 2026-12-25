/**
 * macOS Desktop Floating Assistant (`Siling`) settings panel.
 * Extracted from `unified-settings-panels.jsx` for modularity.
 */

import React, { useEffect, useState } from 'react'
import { CheckIcon, RefreshIcon, ShieldIcon } from '../agents/uaw-icons.jsx'
import { SwitchControl } from './settings-controls.jsx'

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
