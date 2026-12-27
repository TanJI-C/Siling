/**
 * Centered Hero Launchpad for UnifiedAgentWorkspace (`UawHero`).
 * Encapsulates runtime switcher, workspace/remote target popover picker, and Hero Composer.
 * Extracted from `uaw-workspace.jsx` for modularity.
 */

import React, { useEffect, useRef, useState } from 'react'
import { SilingMark } from '../shared/siling-brand.jsx'
import { createImeCompositionTracker } from '../shared/ime-guard.mjs'
import { writeSharedRuntime } from '../../agent-chat-window/contract.mjs'
import { uawRpc } from './uaw-api.mjs'
import { UawComposer } from './uaw-composer.jsx'
import {
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  FolderIcon,
  GitBranchIcon,
  GlobeIcon,
  MessageSquareIcon,
  RuntimeMark,
  ServerIcon,
} from './uaw-icons.jsx'

function primaryQuotaPct(provider) {
  const b = provider?.quota?.buckets?.[0]
  return typeof b?.remainingPercent === 'number' ? Math.round(b.remainingPercent) : null
}

function baseFolderName(p = '') {
  const parts = String(p || '').split('/').filter(Boolean)
  return parts[parts.length - 1] || p || '无工作区'
}

export function UawHero({
  launchProviderId,
  setLaunchProviderId,
  launchTargetId,
  setLaunchTargetId,
  launchCwd,
  setLaunchCwd,
  launchCwdClearedRef,
  activeProviderMeta,
  heroBadgeText,
  orderedProviders,
  providerMap,
  heroTarget,
  targetRuntimes,
  targets,
  customWorkspaces,
  customRemoteWorkspaces,
  recentCwds,
  defaultCwd,
  launchCwdChoices,
  providerSupportsTargetObj,
  pickBestRemoteProvider,
  isHeroChatGptWeb,
  heroChatGptOnline,
  heroChatGptTabs,
  openSettings,
  sessionError,
  onClearSessionError,
  heroComposerRef,
  creating,
  launchModel,
  launchEffort,
  launchMode,
  launchSandbox,
  launchConfig,
  webDraftConfig,
  setWebDraftConfig,
  onLaunchConfigChange,
  onOpenConsult,
  consultAvailable,
  launchPrompt,
  setLaunchPrompt,
  launchAttachments,
  setLaunchAttachments,
  isWorkspaceFileDrag,
  heroComposerDisabled,
  onLaunchNewSession,
}) {
  const [heroPicker, setHeroPicker] = useState('') // '' | 'agent' | 'workspace'
  const heroPickerRef = useRef(null)
  const launchCwdImeRef = useRef(null)
  if (!launchCwdImeRef.current) launchCwdImeRef.current = createImeCompositionTracker()
  const launchCwdIme = launchCwdImeRef.current

  useEffect(() => {
    if (!heroPicker) return
    const onDown = (e) => {
      if (heroPickerRef.current && !heroPickerRef.current.contains(e.target)) {
        setHeroPicker('')
      }
    }
    const onKey = (e) => {
      if (e.key === 'Escape') setHeroPicker('')
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [heroPicker])

  return (
    <div className="uaw-hero">
      <div className="uaw-hero-inner">
        <div className="uaw-hero-heading">
          {launchProviderId === 'dsh' ? (
            <SilingMark size={30} className="uaw-hero-mark is-siling" />
          ) : (
            <RuntimeMark providerId={launchProviderId} size={30} className="uaw-hero-mark" />
          )}
          <h1 className="uaw-hero-title">{activeProviderMeta?.name || 'Unified Agent'}</h1>
          <span className="uaw-hero-badge">{heroBadgeText}</span>
        </div>

        {/* First-Class Horizontal Coding Agent Switcher */}
        {orderedProviders.length > 0 && (
          <div
            className="uaw-hero-agent-bar"
            role="radiogroup"
            aria-label="选择 Coding Agent"
            data-uaw-hero-agent-switcher=""
          >
            {orderedProviders.map((p, idx) => {
              const selected = launchProviderId === p.id
              const isRemoteTarget = launchTargetId !== 'local'
              const supportedOnTarget = !isRemoteTarget || providerSupportsTargetObj(p, heroTarget)
              const remoteRt = isRemoteTarget ? targetRuntimes?.[launchTargetId]?.[p.id] : null
              const effectiveMeta = isRemoteTarget && remoteRt ? { ...p, ...remoteRt } : p
              const pct = primaryQuotaPct(effectiveMeta)
              const st = isRemoteTarget
                ? supportedOnTarget
                  ? remoteRt?.status?.state || 'unknown'
                  : 'local_only'
                : p.status?.state || 'unavailable'
              const isWeb = p.id === 'chatgpt-web'
              const webOnline = Boolean(p.status?.bridgeConnected)
              const shortName = String(p.name || p.id).replace(/\s+CLI$/i, '')
              const selectAgent = (pid) => {
                const clean = writeSharedRuntime(pid)
                setLaunchProviderId(clean)
                const chosen = providerMap.get(clean)
                if (launchTargetId !== 'local' && !providerSupportsTargetObj(chosen, heroTarget)) {
                  setLaunchTargetId('local')
                  const isLocalKnown =
                    !launchCwd ||
                    customWorkspaces.includes(launchCwd) ||
                    recentCwds.includes(launchCwd) ||
                    launchCwd === defaultCwd
                  if (!isLocalKnown) {
                    launchCwdClearedRef.current = !defaultCwd
                    setLaunchCwd(defaultCwd || '')
                  }
                }
                setHeroPicker('')
                uawRpc('preferences.update', { patch: { defaultProviderId: clean } }).catch(() => {})
              }
              const tooltip = isRemoteTarget
                ? !supportedOnTarget
                  ? `${p.name} · 仅支持本机运行（点击将切回本机）`
                  : `${p.name}（${heroTarget?.name || launchTargetId}）· ${
                      st === 'ready' ? '远程已就绪' : st === 'unavailable' ? '远程未检测到 CLI' : '点击可连接远程探测'
                    }${pct !== null ? ` · 剩余配额 ${pct}%` : ''}`
                : isWeb
                  ? webOnline
                    ? `${p.name} · Chrome 双向桥接在线`
                    : `${p.name} · 等待 Chrome 伴随扩展连接`
                  : `${p.name} · ${p.status?.account?.planType || (st === 'ready' ? '已就绪' : '未连接')}${pct !== null ? ` · 剩余配额 ${pct}%` : ''}`
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-agent-option={p.id}
                  data-runtime-id={p.id}
                  tabIndex={selected ? 0 : -1}
                  title={tooltip}
                  className={
                    'uaw-hero-agent-pill uaw-agent-option' +
                    (selected ? ' is-active' : '') +
                    (isWeb ? ' is-web-companion' : '') +
                    ((st === 'unavailable' && !isWeb) || st === 'local_only' ? ' is-offline' : '')
                  }
                  onClick={() => selectAgent(p.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                      e.preventDefault()
                      const next = orderedProviders[(idx + 1) % orderedProviders.length]
                      if (next) {
                        selectAgent(next.id)
                        e.currentTarget.parentElement
                          ?.querySelector(`[data-agent-option="${next.id}"]`)
                          ?.focus()
                      }
                    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                      e.preventDefault()
                      const prev = orderedProviders[(idx - 1 + orderedProviders.length) % orderedProviders.length]
                      if (prev) {
                        selectAgent(prev.id)
                        e.currentTarget.parentElement
                          ?.querySelector(`[data-agent-option="${prev.id}"]`)
                          ?.focus()
                      }
                    }
                  }}
                >
                  <RuntimeMark providerId={p.id} size={14} className="uaw-hero-agent-ic" />
                  <span className="uaw-hero-agent-name">{shortName}</span>
                  <span className="uaw-hero-agent-meta">
                    {isRemoteTarget ? (
                      !supportedOnTarget ? (
                        <span>仅本机</span>
                      ) : (
                        <>
                          <span
                            className={
                              'uaw-dot is-' +
                              (st === 'ready' ? 'ready' : st === 'unavailable' ? 'unavailable' : 'degraded')
                            }
                            aria-hidden="true"
                          />
                          {pct !== null ? (
                            <span>{pct}%</span>
                          ) : st === 'unavailable' ? (
                            <span>离线</span>
                          ) : st === 'unknown' ? (
                            <span>远程</span>
                          ) : null}
                        </>
                      )
                    ) : (
                      <>
                        <span
                          className={'uaw-dot is-' + (isWeb ? (webOnline ? 'ready' : 'degraded') : st)}
                          aria-hidden="true"
                        />
                        {isWeb ? (
                          <span>{webOnline ? '在线' : '未连'}</span>
                        ) : pct !== null ? (
                          <span>{pct}%</span>
                        ) : st !== 'ready' ? (
                          <span>离线</span>
                        ) : null}
                      </>
                    )}
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {/* Borderless Ghost Control Row directly above Composer */}
        <div className="uaw-hero-controls" ref={heroPickerRef}>
          {isHeroChatGptWeb ? (
            <>
              <span className="uaw-hero-web-pill" data-uaw-hero-web-context>
                <GlobeIcon size={13} />
                <span>Chrome 网页会话（无需本地目录）</span>
              </span>
              <button
                type="button"
                className={
                  'uaw-hero-web-pill is-clickable ' +
                  (heroChatGptOnline ? 'is-online' : 'is-offline')
                }
                data-uaw-hero-bridge-status={heroChatGptOnline ? 'online' : 'offline'}
                title="点击打开「协作与扩展」设置查看连接状态与配置"
                onClick={() => openSettings('bridge')}
              >
                <span className={'uaw-dot ' + (heroChatGptOnline ? 'is-ready' : 'is-degraded')} />
                <span>
                  {heroChatGptOnline
                    ? heroChatGptTabs > 0
                      ? `扩展已在线 · ${heroChatGptTabs} 个标签页`
                      : '扩展已在线 · 发送时自动打开'
                    : '扩展未连接 · 点此配置'}
                </span>
              </button>
            </>
          ) : (
            <div className="uaw-picker-wrap uaw-hero-ws-group">
              <button
                type="button"
                className={
                  'uaw-hero-trigger' +
                  (heroPicker === 'workspace' ? ' is-open' : '') +
                  (!launchCwd ? ' is-empty-ws' : '')
                }
                data-uaw-picker="workspace"
                title={launchCwd || '无工作区（通用对话）— 点击选择目录'}
                onClick={() => setHeroPicker((p) => (p === 'workspace' ? '' : 'workspace'))}
              >
                {launchTargetId !== 'local' ? (
                  <ServerIcon size={14} />
                ) : launchCwd ? (
                  <FolderIcon size={14} />
                ) : (
                  <MessageSquareIcon size={14} />
                )}
                <span className="uaw-trigger-trunc">
                  {launchCwd ? baseFolderName(launchCwd) : '无工作区'}
                </span>
                {launchTargetId !== 'local' && (
                  <span className="uaw-project-host-pill">
                    {heroTarget?.name || launchTargetId}
                  </span>
                )}
                <ChevronDownIcon size={13} className="uaw-chev" />
              </button>

              {launchCwd && (
                <button
                  type="button"
                  className="uaw-hero-ws-clear"
                  data-uaw-clear-workspace
                  title="移除工作区，开启无工作区通用对话"
                  aria-label="清除工作区目录"
                  onClick={(e) => {
                    e.stopPropagation()
                    launchCwdClearedRef.current = true
                    setLaunchCwd('')
                    setHeroPicker('')
                  }}
                >
                  <CloseIcon size={12} />
                </button>
              )}

              {heroPicker === 'workspace' && (
                <div className="uaw-menu-pop uaw-picker-pop is-wide" role="dialog" aria-label="工作目录与执行主机">
                  <div className="uaw-menu-group-label">工作目录</div>
                  <button
                    type="button"
                    className={'uaw-menu-item uaw-ws-none-opt' + (!launchCwd ? ' is-selected' : '')}
                    data-uaw-workspace-none
                    onClick={() => {
                      launchCwdClearedRef.current = true
                      setLaunchCwd('')
                      setHeroPicker('')
                    }}
                  >
                    <MessageSquareIcon size={14} />
                    <div className="uaw-menu-item-copy">
                      <strong>无工作区（通用对话）</strong>
                      <small>不绑定项目目录，适合日常问答与通用对话</small>
                    </div>
                    {!launchCwd && <CheckIcon size={14} className="uaw-menu-check" />}
                  </button>

                  <div className="uaw-picker-input-row">
                    <input
                      className="uaw-input"
                      value={launchCwd}
                      placeholder="/path/to/workspace（留空为无工作区）"
                      onChange={(e) => {
                        const next = e.target.value
                        launchCwdClearedRef.current = !next.trim()
                        setLaunchCwd(next)
                      }}
                      onCompositionStart={launchCwdIme.onCompositionStart}
                      onCompositionUpdate={launchCwdIme.onCompositionUpdate}
                      onCompositionEnd={launchCwdIme.onCompositionEnd}
                      onBlur={launchCwdIme.reset}
                      onKeyDown={(e) => {
                        if (launchCwdIme.shouldIgnoreKeyDown(e)) return
                        if (e.key === 'Enter') setHeroPicker('')
                      }}
                    />
                  </div>

                  {launchCwdChoices.length > 0 && (
                    <div className="uaw-picker-scroll">
                      {launchCwdChoices.slice(0, 8).map((c) => (
                        <button
                          key={c.path}
                          type="button"
                          className={'uaw-menu-item' + (launchCwd === c.path ? ' is-selected' : '')}
                          onClick={() => {
                            launchCwdClearedRef.current = false
                            setLaunchCwd(c.path)
                            setHeroPicker('')
                          }}
                        >
                          {c.isWorktree ? <GitBranchIcon size={14} /> : <FolderIcon size={14} />}
                          <div className="uaw-menu-item-copy">
                            <strong>{c.label}</strong>
                            <small>{c.sub}</small>
                          </div>
                          {launchCwd === c.path && <CheckIcon size={14} className="uaw-menu-check" />}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="uaw-menu-sep" />
                  <div className="uaw-menu-group-label">执行主机</div>
                  {targets.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className={'uaw-menu-item' + (launchTargetId === t.id ? ' is-selected' : '')}
                      onClick={() => {
                        setLaunchTargetId(t.id)
                        if (t.id !== 'local') {
                          const currentP = providerMap.get(launchProviderId)
                          if (!providerSupportsTargetObj(currentP, t)) {
                            const nextPid = pickBestRemoteProvider(orderedProviders, t, targetRuntimes)
                            if (nextPid) setLaunchProviderId(nextPid)
                          }
                          const firstRemoteWs = customRemoteWorkspaces.find((r) => r.targetId === t.id)?.path
                          const nextCwd = t.remoteCwd || firstRemoteWs || ''
                          launchCwdClearedRef.current = !nextCwd
                          setLaunchCwd(nextCwd)
                        } else {
                          const isLocalKnown =
                            !launchCwd ||
                            customWorkspaces.includes(launchCwd) ||
                            recentCwds.includes(launchCwd) ||
                            launchCwd === defaultCwd
                          if (!isLocalKnown) {
                            launchCwdClearedRef.current = !defaultCwd
                            setLaunchCwd(defaultCwd || '')
                          }
                        }
                        setHeroPicker('')
                      }}
                    >
                      <ServerIcon size={14} />
                      <div className="uaw-menu-item-copy">
                        <strong>{t.name}</strong>
                        <small>{t.kind === 'local' ? '本机原生进程' : `${t.kind} · ${t.host || t.wsUrl || ''}`}</small>
                      </div>
                      {launchTargetId === t.id && <CheckIcon size={14} className="uaw-menu-check" />}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="uaw-menu-item uaw-menu-action"
                    onClick={() => {
                      setHeroPicker('')
                      openSettings('ws-agents', 'targets')
                    }}
                  >
                    <span>管理远程服务器 CLI…</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {sessionError && (
          <div className="uaw-notice is-error uaw-hero-alert uaw-alert-dismissible" role="alert">
            <span>{sessionError}</span>
            <button
              type="button"
              className="uaw-alert-close"
              aria-label="关闭错误提示"
              onClick={onClearSessionError}
            >
              <CloseIcon size={12} />
            </button>
          </div>
        )}

        {/* Rounded-28px Elevated Composer Card */}
        <UawComposer
          ref={heroComposerRef}
          variant="hero"
          providerMeta={activeProviderMeta}
          session={{
            providerId: launchProviderId,
            cwd: isHeroChatGptWeb ? '' : launchCwd,
            targetId: isHeroChatGptWeb ? 'local' : launchTargetId,
            status: creating ? 'running' : 'idle',
            model: launchModel,
            effort: launchEffort,
            mode: launchMode,
            commands: [],
          }}
          config={isHeroChatGptWeb ? webDraftConfig : launchConfig}
          onWebConfigApplied={setWebDraftConfig}
          selectedModel={launchModel}
          selectedEffort={launchEffort}
          selectedMode={launchMode}
          selectedSandbox={launchSandbox}
          onSelectModel={(nextModel) => onLaunchConfigChange({ model: nextModel })}
          onSelectEffort={(nextEffort) => onLaunchConfigChange({ effort: nextEffort })}
          onSelectMode={(nextMode) =>
            onLaunchConfigChange({ mode: nextMode, permissionProfile: nextMode })
          }
          onSelectSandbox={(nextSandbox) => onLaunchConfigChange({ sandbox: nextSandbox })}
          onPermissionChange={({ sandbox, mode, permissionProfile } = {}) => {
            const nextProfile = permissionProfile || mode
            onLaunchConfigChange({
              ...(sandbox !== undefined ? { sandbox } : {}),
              ...(nextProfile !== undefined ? { mode: nextProfile, permissionProfile: nextProfile } : {}),
            })
          }}
          onOpenConsult={onOpenConsult}
          onOpenBridgeSettings={() => openSettings('bridge')}
          consultAvailable={consultAvailable}
          draftText={launchPrompt}
          onDraftChange={setLaunchPrompt}
          attachments={launchAttachments}
          onAttachmentsChange={setLaunchAttachments}
          externalDragActive={isWorkspaceFileDrag}
          disabled={heroComposerDisabled}
          onSend={(payload) => onLaunchNewSession(payload)}
        />
      </div>
    </div>
  )
}
