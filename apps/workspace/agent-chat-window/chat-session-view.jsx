/**
 * Reusable Embedded UAW Chat Engine for `AgentChatWindowPlugin`.
 *
 * Powered directly by the single-source-of-truth `useUawChatSession` and
 * `useUawFind` hooks + `UawTimeline` + `UawComposer` so every extra workspace
 * (`Library`, `个人管家`, `邮件`) achieves full behavioral parity with Main
 * `Agent 工作台` (optimistic send, queue/preempt, quote ⌘L, side-question ⌘E,
 * edit-and-resend, reply branching, in-chat find ⌘F, shared detailMode,
 * serialized config updates with SSE race guard, and ErrorBoundary resilience).
 */

import React, { forwardRef, useImperativeHandle, useRef } from 'react'
import { WorkspaceErrorBoundary } from '../workspace/shared/error-boundary.jsx'
import { UawComposer } from '../workspace/agents/uaw-composer.jsx'
import { UawFileDropOverlay, useFileDropZone } from '../workspace/agents/uaw-file-drop-zone.jsx'
import { UawFindBar } from '../workspace/agents/uaw-find-bar.jsx'
import {
  CloseIcon,
  ExternalLinkIcon,
  ListChecksIcon,
  PlusIcon,
  RuntimeMark,
  SearchIcon,
  SettingsGearIcon,
} from '../workspace/agents/uaw-icons.jsx'
import { UawTimeline } from '../workspace/agents/uaw-timeline.jsx'
import { getDetailModeMeta } from '../workspace/agents/uaw-chat-session-core.mjs'
import { useUawChatSession } from '../workspace/agents/use-uaw-chat-session.mjs'
import { useUawFind } from '../workspace/agents/use-uaw-find.mjs'
import { formatWorkspaceOriginBadge } from './contract.mjs'
import { QuickActionsBar } from './quick-actions-bar.jsx'

export const ChatSessionView = forwardRef(function ChatSessionView(
  {
    workspaceId = 'library',
    cwd = '',
    sessionKey = '',
    nativeSessionId = '',
    providerId = 'dsh',
    isExistingSession = false,
    sessionTitle = '',
    allowRuntimeSwitch = true,
    workspaceOrigin = null,
    workspaceContext = null,
    quickActions = [],
    contextStrip = null,
    excerpts = [],
    onRemoveExcerpt,
    onClearExcerpts,
    placeholder = '',
    providers = [],
    pendingRequests = [],
    onSessionResolved,
    onJumpSession,
    onProviderChange,
    onBeforeSend,
    onNewSession,
    onOpenInAgentBase,
    onOpenSettings,
    onTimelineLinkClick,
    onRunningChange,
  },
  ref,
) {
  const rootRef = useRef(null)
  const timelineAreaRef = useRef(null)
  const inputRef = useRef(null)
  const composerRef = useRef(null)
  const sendingQuickActionRef = useRef(false)

  const chat = useUawChatSession({
    workspaceId,
    cwd,
    sessionKey,
    nativeSessionId,
    providerId,
    isExistingSession,
    sessionTitle,
    workspaceOrigin,
    workspaceContext,
    excerpts,
    providers,
    externalPendingRequests: pendingRequests,
    onBeforeSend,
    onSessionResolved,
    onRunningChange,
    inputRef,
  })

  const find = useUawFind({
    containerRef: timelineAreaRef,
    active: true,
    scopeKey: chat.displaySession.sessionKey || sessionKey || workspaceId,
    contentDeps: [chat.session, chat.detailMode],
    enableShortcut: true,
    shortcutScopeRef: rootRef,
  })

  useImperativeHandle(
    ref,
    () => ({
      sendPrompt: (text, extra = {}) => chat.sendMessage({ text, ...extra }),
      prefillComposer: chat.prefill,
      interrupt: chat.handleInterrupt,
      resetSession: chat.resetSession,
      clearError: () => chat.setError(''),
      focusComposer: () => inputRef.current?.focus?.(),
      getSessionKey: () => chat.sessionRef.current?.sessionKey || chat.activeKeyRef.current || '',
    }),
    [chat.sendMessage, chat.prefill, chat.handleInterrupt, chat.resetSession, chat.setError, chat.sessionRef, chat.activeKeyRef],
  )

  const originBadge = formatWorkspaceOriginBadge(workspaceOrigin || chat.session?.workspaceOrigin)
  const detailMeta = getDetailModeMeta(chat.detailMode)

  const { isDragActive: isChatFileDrag, dropZoneProps: chatDropProps } = useFileDropZone({
    enabled: true,
    preventNavigation: true,
    stopPropagation: true,
    onDropFiles: (dropRes) => {
      void composerRef.current?.addFiles?.(dropRes)
    },
  })

  return (
    <div
      ref={rootRef}
      className={'acw-chat-core' + (isChatFileDrag ? ' is-file-dragging' : '')}
      data-acw-chat-core=""
      data-acw-provider={chat.effectiveProviderId}
      {...chatDropProps}
    >
      <UawFileDropOverlay active={isChatFileDrag} compact />
      {/* Compact unified runtime + base jump strip */}
      <div className="acw-runtime-strip">
        <div className="acw-runtime-pills" role="group" aria-label="切换 Agent 运行时">
          {chat.runnableProviders.map((p) => {
            const active = p.id === chat.effectiveProviderId
            const offline = p.status?.state === 'unavailable'
            return (
              <button
                key={p.id}
                type="button"
                className={
                  'acw-rt-pill' + (active ? ' is-active' : '') + (offline ? ' is-offline' : '')
                }
                data-acw-runtime={p.id}
                disabled={!allowRuntimeSwitch && !active}
                title={`${p.name || p.id}${p.status?.message ? ` · ${p.status.message}` : ''}`}
                onClick={() => {
                  if (!active && allowRuntimeSwitch) onProviderChange?.(p.id)
                }}
              >
                <RuntimeMark providerId={p.id} size={12} />
                <span>{p.shortName || p.name || p.id}</span>
              </button>
            )
          })}
        </div>

        <div className="acw-runtime-actions">
          {originBadge && (
            <span className={`acw-origin-tag is-${originBadge.tone}`} title={`归属来源：${originBadge.label}`}>
              {originBadge.label}
            </span>
          )}
          <button
            type="button"
            className={'acw-strip-btn' + (chat.detailMode !== 'standard' ? ' is-active' : '')}
            data-acw-action="detail-mode"
            data-detail-mode={chat.detailMode}
            aria-label={`工作细节展示：${detailMeta.label}（点击切换）`}
            title={`工作细节：${detailMeta.label}${detailMeta.sub ? ` · ${detailMeta.sub}` : ''}（点击循环切换，与主工作台同步）`}
            onClick={() => chat.cycleDetailMode()}
          >
            <ListChecksIcon size={12} />
          </button>
          <button
            type="button"
            className={'acw-strip-btn' + (find.findOpen ? ' is-active' : '')}
            data-uaw-find-toggle=""
            data-acw-action="find"
            aria-label="在当前对话中查找关键词"
            aria-pressed={find.findOpen}
            title={find.findOpen ? '关闭查找 (Esc)' : '在当前对话查找关键词 (⌘F)'}
            onClick={() => find.toggleFindBar()}
          >
            <SearchIcon size={12} />
          </button>
          <button
            type="button"
            className="acw-strip-btn"
            data-acw-action="new-session"
            aria-label="新建会话"
            title="新建当前工作区会话"
            onClick={() => onNewSession?.()}
          >
            <PlusIcon size={12} />
          </button>
          <button
            type="button"
            className="acw-strip-btn"
            data-acw-action="open-in-agent-base"
            title="在 Agent 工作台底座中打开此会话"
            onClick={() => onOpenInAgentBase?.(chat.session?.sessionKey || sessionKey || '')}
          >
            <ExternalLinkIcon size={12} />
          </button>
          {onOpenSettings && (
            <button
              type="button"
              className="acw-strip-btn"
              data-acw-action="open-settings"
              title="统一 Agent 与模型设置"
              onClick={onOpenSettings}
            >
              <SettingsGearIcon size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Optional workspace context strip (PromptPin, sync notice, etc.) */}
      {contextStrip ? <div className="acw-context-strip">{contextStrip}</div> : null}

      {/* Optional pinned excerpts from current workspace (Paper / Journal / Mail) */}
      {Array.isArray(excerpts) && excerpts.length > 0 && (
        <div className="acw-excerpts-bar" aria-label="已引用选区">
          <span className="acw-excerpts-count">已引用 {excerpts.length} 段</span>
          <div className="acw-excerpts-chips">
            {excerpts.map((ex, idx) => (
              <span key={ex.id || idx} className="acw-excerpt-chip" title={ex.text}>
                <span className="acw-excerpt-text">{ex.label || String(ex.text || '').slice(0, 32)}</span>
                {onRemoveExcerpt && (
                  <button
                    type="button"
                    aria-label="移除引用"
                    onClick={() => onRemoveExcerpt(ex.id ?? idx)}
                  >
                    <CloseIcon size={10} />
                  </button>
                )}
              </span>
            ))}
          </div>
          {onClearExcerpts && (
            <button type="button" className="acw-excerpts-clear" onClick={onClearExcerpts}>
              清空
            </button>
          )}
        </div>
      )}

      {chat.effectiveProviderId === 'dsh' &&
        chat.config &&
        chat.configProviderId === 'dsh' &&
        (!chat.config.models || chat.config.models.length === 0) && (
          <div className="acw-config-hint" role="note">
            <span>DSH 尚未配置模型 / API Key，可点击右侧配置或切换 Codex / Antigravity</span>
            {onOpenSettings && (
              <button type="button" className="acw-config-hint-btn" onClick={onOpenSettings}>
                配置模型 ↗
              </button>
            )}
          </div>
        )}

      {chat.error && (
        <div className="acw-error-banner" role="alert">
          <span>{chat.error}</span>
          <button type="button" aria-label="关闭错误提示" onClick={() => chat.setError('')}>
            <CloseIcon size={11} />
          </button>
        </div>
      )}

      {/* Shared UAW Timeline + In-Chat Find Bar + ErrorBoundary */}
      <div className="acw-timeline-area" ref={timelineAreaRef}>
        <UawFindBar {...find.findBarProps} />
        {chat.loading && !chat.session ? (
          <div className="acw-loading">正在加载会话…</div>
        ) : (
          <WorkspaceErrorBoundary
            title="浮窗对话渲染出错"
            resetKey={chat.displaySession.sessionKey || sessionKey}
            compact
          >
            <UawTimeline
              compact
              session={chat.displaySession}
              providerMeta={chat.providerMeta}
              detailMode={chat.detailMode}
              pendingRequests={chat.sessionPendingRequests}
              onLinkClick={onTimelineLinkClick}
              onOpenFile={() => {
                onOpenInAgentBase?.(chat.session?.sessionKey || sessionKey || '')
              }}
              onJumpSession={(key) => {
                if (onJumpSession) onJumpSession(key)
                else onOpenInAgentBase?.(key)
              }}
              onBranchTurn={chat.handleBranchTurn}
              onEditResendTurn={chat.handleEditResendTurn}
              onRespondApproval={chat.handleRespondApproval}
              onRespondUserInput={chat.handleRespondUserInput}
              onQuoteSelection={chat.handleQuoteSelection}
              findQuery={find.activeFindQuery}
              findCaseSensitive={find.findCaseSensitive}
            />
          </WorkspaceErrorBoundary>
        )}
      </div>

      {/* Per-workspace declarative quick action buttons + Shared UAW Composer */}
      <div className="acw-composer-dock">
        <QuickActionsBar
          actions={quickActions}
          disabled={false}
          onSend={(prompt) => {
            if (chat.sessionRef.current?.__optimisticCreate || sendingQuickActionRef.current) return
            sendingQuickActionRef.current = true
            const task = chat.isRunning
              ? chat.enqueueMessage({ text: prompt })
              : chat.sendMessage({ text: prompt })
            void Promise.resolve(task)
              .catch(() => {})
              .finally(() => {
                sendingQuickActionRef.current = false
              })
          }}
          onPrefill={(prompt) => chat.prefill(prompt)}
        />
        <UawComposer
          ref={composerRef}
          variant="docked"
          compact
          inputRef={inputRef}
          externalDragActive={isChatFileDrag}
          providerMeta={chat.providerMeta}
          session={chat.displaySession}
          config={chat.config}
          selectedModel={chat.selectedModel}
          selectedEffort={chat.selectedEffort}
          selectedMode={chat.selectedMode}
          selectedSandbox={chat.selectedSandbox}
          onSelectModel={(m) => void chat.handleConfigPatch({ model: m })}
          onSelectEffort={(ef) => void chat.handleConfigPatch({ effort: ef })}
          onSelectMode={(md) => void chat.handleConfigPatch({ mode: md, permissionProfile: md })}
          onSelectSandbox={(sb) => void chat.handleConfigPatch({ sandbox: sb })}
          onPermissionChange={(patch) => void chat.handleConfigPatch(patch)}
          draftText={chat.draft}
          onDraftChange={chat.setDraft}
          attachments={chat.attachments}
          onAttachmentsChange={chat.setAttachments}
          quotes={chat.quotes}
          onRemoveQuote={chat.handleRemoveQuote}
          onClearQuotes={chat.handleClearQuotes}
          onRestoreQuotes={chat.handleRestoreQuotes}
          submitDisabled={Boolean(chat.session?.__optimisticCreate)}
          allowReplyWhileWaiting={chat.hasOnlyNextTurnInput}
          onSend={chat.sendMessage}
          onEnqueue={chat.enqueueMessage}
          onPreempt={chat.preemptMessage}
          queuedMessages={chat.displaySession?.queuedMessages || []}
          onRemoveQueued={chat.handleRemoveQueued}
          onUpdateQueued={chat.handleUpdateQueued}
          onSendQueuedNow={chat.handleSendQueuedNow}
          onMoveQueued={chat.handleMoveQueued}
          onClearQueue={chat.handleClearQueue}
          onSteer={chat.handleSteer}
          onInterrupt={chat.handleInterrupt}
          placeholder={placeholder || `与 ${chat.providerMeta?.name || 'Agent'} 对话…（会话将自动同步至 Agent 工作台）`}
        />
      </div>
    </div>
  )
})
