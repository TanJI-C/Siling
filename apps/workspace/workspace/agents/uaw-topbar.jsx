/**
 * Fixed 44px Top Bar for UnifiedAgentWorkspace (`UawTopbar`).
 * Extracted from `uaw-workspace.jsx` for modularity.
 */

import React from 'react'
import { WorkspaceSwitcher, WorkspaceToolbarActions } from '../shell/workbench.jsx'
import { formatWorkspaceOriginBadge } from '../../agent-chat-window/contract.mjs'
import { BotAvatar } from './uaw-bot-studio.jsx'
import { DshMenuSelect } from './uaw-menu-select.jsx'
import { DETAIL_MODES } from './uaw-timeline-groups.mjs'
import {
  ArrowLeftIcon,
  CalendarClockIcon,
  CornerDownRightIcon,
  ForkIcon,
  GitBranchIcon,
  ListChecksIcon,
  MessageSquareIcon,
  PanelLeftIcon,
  PanelRightIcon,
  RuntimeMark,
  SearchIcon,
  SwapIcon,
  WandIcon,
} from './uaw-icons.jsx'

export function UawTopbar({
  onOrdinary,
  onLibrary,
  onMail,
  onPersonal,
  sidebarOpen,
  onToggleSidebar,
  automationsOpen,
  activeBotStudioId,
  bots,
  onOpenBotStudio,
  activeSession,
  activeProviderMeta,
  gitInfo,
  onOpenSession,
  onOpenGitInspector,
  sseStatus,
  onReconnectStream,
  parallelActiveSessions,
  detailMode,
  onDetailModeChange,
  findOpen,
  onToggleFind,
  runnableProvidersCount,
  onOpenConsult,
  onForkSession,
  onOpenSubtopic,
  onOpenHandoff,
  inspectorOpen,
  inspectorFocusMode,
  onRestoreChat,
  onToggleInspector,
}) {
  return (
    <header className="uaw-topbar">
      <div className="uaw-topbar-left">
        <WorkspaceSwitcher
          active="agents"
          onOrdinary={onOrdinary}
          onLibrary={onLibrary}
          onAgents={() => {}}
          onMail={onMail}
          onPersonal={onPersonal}
          compact
        />
        <span className="uaw-topbar-sep" aria-hidden="true" />
        <button
          type="button"
          className={'uaw-ghost-icon' + (sidebarOpen ? ' is-active' : '')}
          title={sidebarOpen ? '收起左侧工作区栏' : '展开左侧工作区栏'}
          aria-label={sidebarOpen ? '收起左侧工作区栏' : '展开左侧工作区栏'}
          onClick={onToggleSidebar}
        >
          <PanelLeftIcon size={16} />
        </button>
      </div>

      <div className="uaw-topbar-center">
        {automationsOpen ? (
          <div className="uaw-chat-heading">
            <CalendarClockIcon size={16} className="uaw-chat-heading-ic" />
            <span className="uaw-topbar-title">自动化</span>
            <span className="uaw-branch-pill">跨 Agent 定时任务</span>
          </div>
        ) : activeBotStudioId ? (
          (() => {
            const studioBot = bots.find((b) => b.id === activeBotStudioId)
            return studioBot ? (
              <div className="uaw-chat-heading">
                <BotAvatar icon={studioBot.icon} accent={studioBot.accent} size={18} paused={studioBot.paused} />
                <span className="uaw-topbar-title">{studioBot.name}</span>
                <span className="uaw-branch-pill">常驻 Bot 工作室</span>
              </div>
            ) : null
          })()
        ) : activeSession ? (
          <div className="uaw-chat-heading">
            {activeSession.botId && (() => {
              const ownerBot = bots.find((b) => b.id === activeSession.botId)
              return ownerBot ? (
                <button
                  type="button"
                  className="uaw-ctx-crumb-btn"
                  title={`返回 Bot「${ownerBot.name}」工作室`}
                  onClick={() => onOpenBotStudio(ownerBot.id)}
                >
                  <BotAvatar icon={ownerBot.icon} accent={ownerBot.accent} size={15} paused={ownerBot.paused} />
                  <span>{ownerBot.name}</span>
                </button>
              ) : null
            })()}
            {activeSession.parentSessionKey && (
              <button
                type="button"
                className="uaw-ctx-crumb-btn"
                title={activeSession.topicKind === 'branch' ? '返回原会话' : '返回父话题'}
                onClick={() => onOpenSession(activeSession.parentSessionKey)}
              >
                <ArrowLeftIcon size={11} />
                <span>{activeSession.topicKind === 'branch' ? '原会话' : '父话题'}</span>
              </button>
            )}
            <RuntimeMark providerId={activeSession.providerId} size={15} className="uaw-chat-heading-ic" />
            <span className="uaw-topbar-title" title={activeSession.title}>
              {activeSession.title}
            </span>
            {activeSession.workspaceOrigin && (() => {
              const ob = formatWorkspaceOriginBadge(activeSession.workspaceOrigin)
              return ob ? (
                <span className={`uaw-origin-badge is-${ob.tone}`} title={`来自工作区：${ob.label}`}>
                  {ob.label}
                </span>
              ) : null
            })()}
            {gitInfo?.branch && (
              <button
                type="button"
                className={
                  'uaw-branch-pill is-clickable' +
                  (activeSession.worktreePath && activeSession.worktreePath !== activeSession.cwd ? ' is-bound-wt' : '')
                }
                title={
                  activeSession.worktreePath && activeSession.worktreePath !== activeSession.cwd
                    ? `已关联工作树 ${gitInfo.branch} (${activeSession.worktreePath}) — 点击打开 Git 与 Worktree 面板`
                    : `Git 分支 ${gitInfo.branch} — 点击打开 Git 与 Worktree 面板`
                }
                onClick={onOpenGitInspector}
              >
                <GitBranchIcon size={11} />
                <span>{gitInfo.branch}</span>
              </button>
            )}
          </div>
        ) : null}
      </div>

      <div className="uaw-topbar-right">
        {sseStatus !== 'connected' && (
          <button
            type="button"
            className="uaw-sse-pill"
            onClick={onReconnectStream}
            title="点击重新建立实时事件流连接"
          >
            <span className="uaw-dot is-auth_required" />
            <span>{sseStatus === 'reconnecting' ? '重连中' : '连接中'}</span>
          </button>
        )}

        {parallelActiveSessions.length > 0 && (
          <label className="uaw-parallel-pill" title="跳转到正在运行的会话">
            <span className="uaw-spin-xs" aria-hidden="true" />
            <span>{parallelActiveSessions.length} 运行中</span>
            <select
              aria-label="跳转到运行中会话"
              value=""
              onChange={(e) => {
                if (e.target.value) onOpenSession(e.target.value)
              }}
            >
              <option value="">跳转…</option>
              {parallelActiveSessions.map((s) => (
                <option key={s.sessionKey} value={s.sessionKey}>
                  [{s.providerId}] {s.title}
                </option>
              ))}
            </select>
          </label>
        )}

        <DshMenuSelect
          icon={<ListChecksIcon size={14} className="uaw-ghost-select-ic" />}
          ariaLabel="工具与步骤展示详细程度"
          dataKey="detail-mode"
          heading="工作细节展示"
          title="设置思考过程与连续工具调用的折叠详略"
          placement="bottom"
          align="end"
          compact={false}
          value={detailMode}
          options={DETAIL_MODES}
          onChange={onDetailModeChange}
        />

        <button
          type="button"
          className={'uaw-ghost-icon' + (findOpen ? ' is-active' : '')}
          data-uaw-find-toggle=""
          title={findOpen ? '关闭页内查找 (Esc)' : '在当前页面查找关键词 (⌘F)'}
          aria-label="在当前页面查找关键词"
          aria-pressed={findOpen}
          onClick={onToggleFind}
        >
          <SearchIcon size={15} />
        </button>

        {runnableProvidersCount > 0 && (
          <button
            type="button"
            className="uaw-ghost-icon"
            data-uaw-topbar-consult
            title="跨 Agent 优化 Prompt / 咨询（支持引用 ChatGPT 网页讨论）"
            aria-label="跨 Agent 优化 Prompt / 咨询"
            onClick={onOpenConsult}
          >
            <WandIcon size={15} />
          </button>
        )}

        {activeSession && !activeBotStudioId && !automationsOpen && activeProviderMeta?.capabilities?.sessionFork && (
          <button
            type="button"
            className="uaw-ghost-icon"
            title="在当前 Agent 中原生 Fork 此会话"
            aria-label="Fork 会话"
            onClick={onForkSession}
          >
            <ForkIcon size={15} />
          </button>
        )}

        {activeSession && !activeBotStudioId && !automationsOpen && (
          <button
            type="button"
            className="uaw-ghost-btn"
            data-uaw-new-subtopic-btn=""
            title="从当前会话开启子话题或派发独立 Worktree 子任务"
            onClick={onOpenSubtopic}
          >
            <CornerDownRightIcon size={13} />
            <span>子话题</span>
          </button>
        )}

        {activeSession && !activeBotStudioId && !automationsOpen && (
          <button
            type="button"
            className="uaw-ghost-btn"
            title="保持原会话不变，将上下文交接到另一个 Agent 运行时"
            onClick={onOpenHandoff}
          >
            <SwapIcon size={14} />
            <span>迁移 Agent</span>
          </button>
        )}

        {inspectorOpen && inspectorFocusMode && (
          <button
            type="button"
            className="uaw-ghost-btn uaw-restore-chat-btn"
            data-uaw-restore-chat-btn=""
            title="恢复显示中间对话区域"
            onClick={onRestoreChat}
          >
            <MessageSquareIcon size={13} />
            <span>显示对话</span>
          </button>
        )}

        <button
          type="button"
          className={'uaw-ghost-icon' + (inspectorOpen ? ' is-active' : '')}
          data-uaw-inspector-toggle
          title={inspectorOpen ? '收起右侧检视器' : '打开右侧检视器（Git · 文件 · 终端 · 产出 · 追问）'}
          aria-label="切换右侧检视器"
          aria-pressed={inspectorOpen}
          onClick={onToggleInspector}
        >
          <PanelRightIcon size={16} />
        </button>

        <WorkspaceToolbarActions workspace="agents" className="uaw-ghost-icon" />
      </div>
    </header>
  )
}
