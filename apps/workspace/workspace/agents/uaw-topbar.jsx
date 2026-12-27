/**
 * Minimal 44px Top Bar for UnifiedAgentWorkspace (`UawTopbar`).
 *
 * Gemini-inspired squeeze architecture:
 * - Spans the full window width when the right sidebar is closed, keeping
 *   the right-sidebar toggle (`PanelRightIcon`) at the top-right edge.
 * - When the right sidebar opens, `.uaw-topbar` sits in the left/primary
 *   grid column so chat-level controls cleanly shift left against the divider,
 *   making room for the right sidebar's own flush 44px top navigation strip.
 * - Deliberately minimal: session lifecycle actions (Subtopic, Handoff, Fork)
 *   live in the left session sidebar right-click menu; detail verbosity lives
 *   in Siling Settings (opened from the bottom-left of the session sidebar).
 */

import React, { useEffect, useRef, useState } from 'react'
import { WorkspaceSwitcher } from '../shell/workbench.jsx'
import { WorkspaceUpdateButton } from '../shell/workspace-update.jsx'
import { formatWorkspaceOriginBadge } from '../../agent-chat-window/contract.mjs'
import { BotAvatar } from './uaw-bot-studio.jsx'
import {
  ArrowLeftIcon,
  CalendarClockIcon,
  MoreVerticalIcon,
  PanelLeftIcon,
  PanelRightIcon,
  RuntimeMark,
  SearchIcon,
  WandIcon,
} from './uaw-icons.jsx'

function resolveTopbarDensity(innerWidth) {
  if (!innerWidth || innerWidth >= 740) return 'full'
  if (innerWidth >= 540) return 'compact'
  return 'tight'
}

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
  onOpenSession,
  sseStatus,
  onReconnectStream,
  findOpen,
  onToggleFind,
  runnableProvidersCount,
  onOpenConsult,
  inspectorOpen,
  inspectorFocusMode,
  onRestoreChat,
  onToggleInspector,
}) {
  const headerRef = useRef(null)
  const moreWrapRef = useRef(null)
  const moreBtnRef = useRef(null)
  const [topbarWidth, setTopbarWidth] = useState(1280)
  const [moreOpen, setMoreOpen] = useState(false)

  useEffect(() => {
    const el = headerRef.current
    if (!el) return
    const sync = () => {
      const rectW = el.getBoundingClientRect().width
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null
      const padX = cs ? (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) : 0
      const inner = Math.round(rectW - padX)
      if (inner > 0) setTopbarWidth(inner)
    }
    sync()
    const mo =
      typeof MutationObserver === 'function' && typeof document !== 'undefined'
        ? new MutationObserver(sync)
        : null
    if (mo && document.documentElement) {
      mo.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-native-mac-app', 'style'],
      })
    }
    if (typeof ResizeObserver !== 'function') {
      return () => mo?.disconnect()
    }
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => {
      ro.disconnect()
      mo?.disconnect()
    }
  }, [])

  const density = resolveTopbarDensity(topbarWidth)
  const isTight = density === 'tight'

  useEffect(() => {
    if (!isTight && moreOpen) setMoreOpen(false)
  }, [isTight, moreOpen])

  useEffect(() => {
    if (!moreOpen) return
    const onDown = (e) => {
      if (moreWrapRef.current && !moreWrapRef.current.contains(e.target)) {
        setMoreOpen(false)
      }
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setMoreOpen(false)
        moreBtnRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [moreOpen])

  const isFocusMode = Boolean(inspectorOpen && inspectorFocusMode)

  return (
    <header
      ref={headerRef}
      className={
        'uaw-topbar' +
        (inspectorOpen && !inspectorFocusMode ? ' is-squeezed' : '') +
        (isFocusMode ? ' is-focus-sidebar' : '') +
        (density !== 'full' ? ` is-${density}` : '')
      }
      data-uaw-topbar-density={density}
    >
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

      {!isFocusMode && (
        <>
          <div className="uaw-topbar-center">
        {automationsOpen ? (
          <div className="uaw-chat-heading">
            <CalendarClockIcon size={15} className="uaw-chat-heading-ic" />
            <span className="uaw-topbar-title">自动化</span>
          </div>
        ) : activeBotStudioId ? (
          (() => {
            const studioBot = bots.find((b) => b.id === activeBotStudioId)
            return studioBot ? (
              <div className="uaw-chat-heading">
                <BotAvatar icon={studioBot.icon} accent={studioBot.accent} size={18} paused={studioBot.paused} />
                <span className="uaw-topbar-title">{studioBot.name}</span>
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
            {!isTight && activeSession.workspaceOrigin && (() => {
              const ob = formatWorkspaceOriginBadge(activeSession.workspaceOrigin)
              return ob ? (
                <span className={`uaw-origin-badge is-${ob.tone}`} title={`来自工作区：${ob.label}`}>
                  {ob.label}
                </span>
              ) : null
            })()}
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

        {!isTight ? (
          <>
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
          </>
        ) : (
          <div className="uaw-topbar-more-wrap" ref={moreWrapRef}>
            <button
              ref={moreBtnRef}
              type="button"
              className={'uaw-ghost-icon' + (moreOpen ? ' is-active' : '')}
              data-uaw-topbar-more=""
              title="更多操作"
              aria-label="更多操作"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <MoreVerticalIcon size={15} />
            </button>

            {moreOpen && (
              <div className="uaw-menu-pop uaw-topbar-more-pop" role="menu" aria-label="更多操作">
                <button
                  type="button"
                  role="menuitem"
                  data-uaw-find-toggle=""
                  className={'uaw-menu-item' + (findOpen ? ' is-selected' : '')}
                  onClick={() => {
                    setMoreOpen(false)
                    onToggleFind()
                  }}
                >
                  <SearchIcon size={14} />
                  <span>页内查找 (⌘F)</span>
                </button>
                {runnableProvidersCount > 0 && (
                  <button
                    type="button"
                    role="menuitem"
                    className="uaw-menu-item"
                    data-uaw-topbar-consult
                    onClick={() => {
                      setMoreOpen(false)
                      onOpenConsult()
                    }}
                  >
                    <WandIcon size={14} />
                    <span>跨 Agent 优化 Prompt / 咨询</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <WorkspaceUpdateButton />

        {!inspectorOpen && (
          <button
            type="button"
            className="uaw-ghost-icon"
            data-uaw-inspector-toggle
            title="打开右侧侧边栏（Git · 文件 · 终端 · 产出 · 追问）"
            aria-label="打开右侧侧边栏"
            aria-pressed={false}
            onClick={onToggleInspector}
          >
            <PanelRightIcon size={16} />
          </button>
        )}
      </div>
        </>
      )}
    </header>
  )
}
