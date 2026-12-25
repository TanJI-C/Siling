import React, { useState, useEffect, useRef } from 'react'
import { ClipView } from '../capture/clip-view.jsx'
import { QuickChatView } from './quick-chat-view.jsx'
import { PersonalDesk } from '../personal/personal-view.jsx'
import { ResearchDesk } from '../library/research-desk.jsx'
import { AgentWorkspace, libraryChatKind } from './agent-workspace.jsx'
import { PromptInspectorProvider } from '../library/prompt-inspector.jsx'
import * as workbenchMod from './workbench.jsx'
import {
  WorkspaceIcon,
  WorkspaceSwitcher,
  openWorkspaceSettings,
} from './workbench.jsx'
import { WorkspaceUpdateButton } from './workspace-update.jsx'
import { UnifiedSettingsHost } from './unified-settings-host.jsx'
import { UnifiedAgentWorkspace } from '../agents/uaw-workspace.jsx'
import * as uawApiMod from '../agents/uaw-api.mjs'
import { prefetchUawBootstrap } from '../agents/uaw-api.mjs'
import * as imeGuardMod from '../shared/ime-guard.mjs'
import * as markdownMod from '../shared/markdown.jsx'
import * as uawIconsMod from '../agents/uaw-icons.jsx'
import { createLazyChunkComponent, registerChunkHostRuntime } from '../shared/lazy-chunk.mjs'
import { MailWorkspace } from '../mail/mail-workspace.jsx'
import { prefetchMailBootstrap } from '../mail/mail-api.mjs'
import { applySilingAccent, installSilingFavicon, readSilingAccent } from '../shared/siling-brand.jsx'
import { WorkspaceErrorBoundary } from '../shared/error-boundary.jsx'
import { installGlobalClientErrorLogging } from '../shared/client-log.mjs'

registerChunkHostRuntime({
  hostRequire: typeof window !== 'undefined' ? window.__SILING_HOST_REQUIRE__ : null,
  modules: {
    '@siling/uaw-api': uawApiMod,
    '@siling/ime-guard': imeGuardMod,
    '@siling/markdown': markdownMod,
    '@siling/uaw-icons': uawIconsMod,
    '@siling/workbench': workbenchMod,
  },
})

const ScratchpadView = createLazyChunkComponent('editors', 'ScratchpadView', { label: '随手记编辑器' })

const browserId = () => {
  let id = sessionStorage.getItem('siling.browse')
  if (!id) {
    id = 'browse-' + crypto.randomUUID()
    sessionStorage.setItem('siling.browse', id)
  }
  return id
}
const isClipPopup = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('view') === 'clip' || window.location.hash === '#library-clip'
  } catch {
    return false
  }
}
const isQuickChatPopup = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('view') === 'quick-chat'
  } catch {
    return false
  }
}
const isScratchpadPopup = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('view') === 'scratchpad'
  } catch {
    return false
  }
}
const isStandalonePopup = () => isClipPopup() || isQuickChatPopup() || isScratchpadPopup()
const isClipSectionRequest = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('section') === 'clip' || window.location.hash === '#section=clip'
  } catch {
    return false
  }
}
const isMeetingSectionRequest = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('section') === 'meeting' || window.location.hash === '#section=meeting'
  } catch {
    return false
  }
}
const isScratchpadSectionRequest = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('section') === 'scratchpad' || window.location.hash === '#section=scratchpad'
  } catch {
    return false
  }
}
const isPersonalWorkspaceRequest = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('workspace') === 'personal' || window.location.hash === '#workspace=personal'
  } catch {
    return false
  }
}
const isLibraryWorkspaceRequest = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    const h = String(window.location.hash || '')
    return params.get('workspace') === 'library' || h === '#workspace=library' || h.startsWith('#workspace=library&')
  } catch {
    return false
  }
}
const getRequestedAgentSessionKey = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    if (params.get('workspace') === 'agents' && params.get('session')) {
      return params.get('session') || ''
    }
    const rawHash = String(window.location.hash || '').replace(/^#/, '')
    if (rawHash.startsWith('workspace=agents&')) {
      const hp = new URLSearchParams(rawHash)
      return hp.get('session') || ''
    }
  } catch {
    // ignore
  }
  return ''
}
const isAgentsWorkspaceRequest = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    const h = String(window.location.hash || '')
    return params.get('workspace') === 'agents' || h === '#workspace=agents' || h.startsWith('#workspace=agents&')
  } catch {
    return false
  }
}
const getRequestedMailThreadId = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    if (params.get('workspace') === 'mail' && params.get('thread')) {
      return params.get('thread') || ''
    }
    const rawHash = String(window.location.hash || '').replace(/^#/, '')
    if (rawHash.startsWith('workspace=mail&')) {
      const hp = new URLSearchParams(rawHash)
      return hp.get('thread') || ''
    }
  } catch {
    // ignore
  }
  return ''
}
const isMailWorkspaceRequest = () => {
  try {
    const params = new URLSearchParams(window.location.search)
    const h = String(window.location.hash || '')
    return params.get('workspace') === 'mail' || h === '#workspace=mail' || h.startsWith('#workspace=mail&')
  } catch {
    return false
  }
}
export const inject = ['slots', 'uiWorkspace', 'workspaces', 'layout', 'sessions', 'modelDirectories']
export function apply(ctx) {
  installGlobalClientErrorLogging()
  applySilingAccent(readSilingAccent())
  installSilingFavicon()
  const guest = browserId()
  const panel = 'library-workspace'
  const agentsPanel = 'unified-agent-workspace'
  const mailPanel = 'mail-workspace'
  const personalPanel = 'personal-workspace'
  const resumeKey = 'siling.workspace.resume'
  const lastModeKey = 'siling.workspace.lastMode'
  const modeKey = (id) => 'siling.workspace.mode.' + id
  const PAPER_SESSION_RE = /^siling-paper-([a-f0-9]{24})(?:-[a-f0-9-]{36})?$/
  const readLastMode = () => {
    try {
      return localStorage.getItem(lastModeKey)
    } catch {
      return null
    }
  }
  const saveLastMode = (mode) => {
    if (isStandalonePopup()) return
    try {
      localStorage.setItem(lastModeKey, mode)
    } catch {
      // ignore storage error
    }
  }
  const syncShellChrome = (active) => {
    if (active) document.documentElement.dataset.libraryWorkspaceActive = 'true'
    else delete document.documentElement.dataset.libraryWorkspaceActive
  }
  const syncDocumentTitle = (mode) => {
    if (typeof document === 'undefined') return
    if (isQuickChatPopup()) {
      document.title = 'Siling · 随心聊'
      return
    }
    if (isScratchpadPopup()) {
      document.title = 'Siling · 随手记'
      return
    }
    if (isClipPopup()) {
      document.title = 'Siling · 随手剪藏'
      return
    }
    const titles = {
      agents: 'Siling · Agent 工作台',
      library: 'Siling · Library',
      personal: 'Siling · 个人管家',
      mail: 'Siling · 邮件',
      ordinary: 'Siling · 普通对话',
    }
    document.title = titles[mode] || 'Siling'
  }
  const syncWorkspaceHash = (mode) => {
    syncDocumentTitle(mode)
    if (isStandalonePopup()) return
    try {
      const url = new URL(window.location.href)
      const curHash = url.hash || ''
      if (
        mode === 'library' &&
        (curHash === '#section=clip' ||
          curHash === '#library-clip' ||
          curHash === '#section=meeting' ||
          curHash === '#library-meeting' ||
          curHash === '#section=scratchpad' ||
          curHash.startsWith('#workspace=library&'))
      )
        return
      if (url.searchParams.has('workspace')) {
        url.searchParams.delete('workspace')
      }
      const nextHash =
        mode === 'agents'
          ? '#workspace=agents'
          : mode === 'mail'
            ? '#workspace=mail'
            : mode === 'personal'
              ? '#workspace=personal'
              : mode === 'library'
                ? '#workspace=library'
                : curHash === '#workspace=agents' ||
                    curHash === '#workspace=library' ||
                    curHash === '#workspace=mail' ||
                    curHash === '#workspace=personal'
                  ? ''
                  : curHash
      url.hash = nextHash
      const nextHref = `${url.pathname}${url.search}${url.hash}`
      const curHref = `${window.location.pathname}${window.location.search}${window.location.hash}`
      if (curHref === nextHref) return
      window.history.replaceState(null, '', nextHref)
    } catch {
      // Ignore history restrictions
    }
  }
  // A blank Session can be reused by DSH's New Session command. Only restore
  // its desk on a page reload, never just because its id was seen before.
  let resume = sessionStorage.getItem(resumeKey)
  const isOrdinaryWorkspaceRequest = () => {
    const params = new URLSearchParams(window.location.search)
    return params.get('workspace') === 'ordinary' || window.location.hash === '#workspace=ordinary'
  }
  const storedLastMode = readLastMode()
  const initialMode = isOrdinaryWorkspaceRequest()
    ? 'ordinary'
    : isStandalonePopup() ||
        isClipSectionRequest() ||
        isMeetingSectionRequest() ||
        isScratchpadSectionRequest() ||
        isLibraryWorkspaceRequest()
      ? 'library'
      : isPersonalWorkspaceRequest()
        ? 'personal'
        : isAgentsWorkspaceRequest()
          ? 'agents'
          : isMailWorkspaceRequest()
            ? 'mail'
            : storedLastMode && storedLastMode !== 'ordinary'
              ? storedLastMode
              : 'agents'
  const wantsInitialCustom =
    initialMode === 'library' || initialMode === 'personal' || initialMode === 'agents' || initialMode === 'mail'
  syncDocumentTitle(initialMode)
  let autoRestored = !wantsInitialCustom

  // Single unified shell: Library and Personal Manager share one persistent AgentWorkspace
  // so Agent Chat open/dock/float/geometry state never resets when switching workspaces.
  let activeWorkspace = initialMode === 'personal' ? 'personal' : 'library'
  let pendingPanelWorkspace = null
  let ordinaryClickedAt = 0
  const workspaceListeners = new Set()
  const setActiveWorkspace = (next) => {
    if (activeWorkspace === next) return
    activeWorkspace = next
    for (const listener of workspaceListeners) listener(next)
  }

  const openDesk = (id, { restore = false, remember = true } = {}) => {
    resume = null
    autoRestored = true
    ordinaryClickedAt = 0
    if (!restore) {
      const paper = PAPER_SESSION_RE.exec(id || '')
      if (paper) {
        sessionStorage.setItem('siling.currentPaper', paper[1])
        sessionStorage.setItem('siling.paperChat.' + paper[1], id)
      } else sessionStorage.removeItem('siling.currentPaper')
    }
    pendingPanelWorkspace = 'library'
    setActiveWorkspace('library')
    if (remember) saveLastMode('library')
    sessionStorage.setItem(resumeKey, id || guest)
    syncShellChrome(true)
    syncWorkspaceHash('library')
    ctx.layout.selectPanel(panel)
  }
  const openPersonal = (id, { remember = true } = {}) => {
    resume = null
    autoRestored = true
    ordinaryClickedAt = 0
    pendingPanelWorkspace = 'personal'
    setActiveWorkspace('personal')
    if (remember) saveLastMode('personal')
    sessionStorage.setItem(resumeKey, 'personal:' + (id || guest))
    syncShellChrome(true)
    syncWorkspaceHash('personal')
    ctx.layout.selectPanel(panel)
  }
  const openAgents = ({ remember = true, sessionKey = '' } = {}) => {
    resume = null
    autoRestored = true
    ordinaryClickedAt = 0
    pendingPanelWorkspace = null
    if (sessionKey) {
      try {
        sessionStorage.setItem('uaw.activeSession', sessionKey)
      } catch {}
      try {
        window.dispatchEvent(new CustomEvent('uaw:focus-session', { detail: { sessionKey } }))
      } catch {}
    }
    if (remember) saveLastMode('agents')
    syncShellChrome(true)
    syncWorkspaceHash('agents')
    ctx.layout.selectPanel(agentsPanel)
  }
  const getCurrentWorkspace = () => {
    const current = ctx.layout.panelInfo.getSnapshot().activePanelId
    if (current === agentsPanel) return 'agents'
    if (current === mailPanel) return 'mail'
    if (current === personalPanel) return 'personal'
    if (current === panel) return activeWorkspace === 'personal' ? 'personal' : 'library'
    return 'agents'
  }
  const openUnifiedSettings = (tab = 'general', workspace = '') => {
    openWorkspaceSettings({
      workspace: workspace || getCurrentWorkspace(),
      tab,
    })
  }

  const requestedAgentSession = getRequestedAgentSessionKey()
  if (requestedAgentSession) {
    try {
      sessionStorage.setItem('uaw.activeSession', requestedAgentSession)
    } catch {}
  }

  const requestedMailThread = getRequestedMailThreadId()
  if (requestedMailThread) {
    try {
      sessionStorage.setItem('mail.pendingThread', requestedMailThread)
    } catch {}
  }

  const openMail = ({ remember = true, threadId = '' } = {}) => {
    resume = null
    autoRestored = true
    ordinaryClickedAt = 0
    pendingPanelWorkspace = null
    const tid = String(threadId || '').trim()
    if (tid) {
      try {
        sessionStorage.setItem('mail.pendingThread', tid)
      } catch {}
      try {
        window.dispatchEvent(new CustomEvent('mail:focus-thread', { detail: { threadId: tid } }))
      } catch {}
    }
    if (remember) saveLastMode('mail')
    syncShellChrome(true)
    syncWorkspaceHash('mail')
    ctx.layout.selectPanel(mailPanel)
  }
  const ordinary = (id) => {
    resume = null
    autoRestored = true
    pendingPanelWorkspace = null
    ordinaryClickedAt = Date.now()
    sessionStorage.removeItem(resumeKey)
    saveLastMode('ordinary')
    if (id) localStorage.setItem(modeKey(id), 'chat')
    syncShellChrome(false)
    syncWorkspaceHash('ordinary')
    ctx.layout.selectPanel(null)
  }
  let previousPanel = ctx.layout.panelInfo.getSnapshot().activePanelId
  syncShellChrome(
    previousPanel === panel ||
      previousPanel === personalPanel ||
      previousPanel === agentsPanel ||
      previousPanel === mailPanel ||
      wantsInitialCustom,
  )
  ctx.effect(() => {
    const unsubscribe = ctx.layout.panelInfo.subscribe(() => {
      const current = ctx.layout.panelInfo.getSnapshot().activePanelId
      if (current === personalPanel) {
        autoRestored = true
        pendingPanelWorkspace = 'personal'
        setActiveWorkspace('personal')
        saveLastMode('personal')
        syncShellChrome(true)
        syncWorkspaceHash('personal')
        previousPanel = panel
        ctx.layout.selectPanel(panel)
        return
      }
      const isCustom = current === panel || current === agentsPanel || current === mailPanel
      syncShellChrome(isCustom)
      if ((previousPanel === panel || previousPanel === agentsPanel || previousPanel === mailPanel) && !isCustom) {
        resume = null
        pendingPanelWorkspace = null
        sessionStorage.removeItem(resumeKey)
        if (current === null) {
          saveLastMode('ordinary')
          syncWorkspaceHash('ordinary')
        }
      } else if (current === panel) {
        autoRestored = true
        if (pendingPanelWorkspace) {
          setActiveWorkspace(pendingPanelWorkspace)
          pendingPanelWorkspace = null
        } else if (previousPanel !== panel) {
          // Opened directly from DSH sidebar "Library 工作台"
          setActiveWorkspace('library')
        }
        saveLastMode(activeWorkspace)
        syncWorkspaceHash(activeWorkspace)
      } else if (current === agentsPanel) {
        autoRestored = true
        saveLastMode('agents')
        syncWorkspaceHash('agents')
      } else if (current === mailPanel) {
        autoRestored = true
        saveLastMode('mail')
        syncWorkspaceHash('mail')
      }
      previousPanel = current
    })
    const onHashChange = () => {
      const current = ctx.layout.panelInfo.getSnapshot().activePanelId
      const reqAgentSession = getRequestedAgentSessionKey()
      const reqMailThread = getRequestedMailThreadId()
      if (isAgentsWorkspaceRequest() && (current !== agentsPanel || reqAgentSession)) {
        openAgents({ sessionKey: reqAgentSession })
      } else if (isMailWorkspaceRequest() && (current !== mailPanel || reqMailThread)) {
        openMail({ threadId: reqMailThread })
      } else if (isPersonalWorkspaceRequest() && (current !== panel || activeWorkspace !== 'personal')) {
        openPersonal(null)
      } else if (isClipSectionRequest()) {
        sessionStorage.setItem('siling.pendingSection', 'clip')
        if (current !== panel || activeWorkspace !== 'library') {
          openDesk(null, { restore: true })
        }
      } else if (isMeetingSectionRequest()) {
        sessionStorage.setItem('siling.pendingSection', 'meeting')
        if (current !== panel || activeWorkspace !== 'library') {
          openDesk(null, { restore: true })
        }
      } else if (isScratchpadSectionRequest()) {
        sessionStorage.setItem('siling.pendingSection', 'scratchpad')
        if (current !== panel || activeWorkspace !== 'library') {
          openDesk(null, { restore: true })
        }
      } else if (isLibraryWorkspaceRequest() && (current !== panel || activeWorkspace !== 'library')) {
        openDesk(null, { restore: true })
      }
    }
    window.addEventListener('hashchange', onHashChange)
    const prefetchTimer = isStandalonePopup()
      ? null
      : setTimeout(() => {
          void prefetchUawBootstrap().catch(() => {})
          void prefetchMailBootstrap().catch(() => {})
        }, 80)
    return () => {
      if (prefetchTimer) clearTimeout(prefetchTimer)
      window.removeEventListener('hashchange', onHashChange)
      unsubscribe()
      syncShellChrome(false)
    }
  })
  // Auto-open Quick Clip floating panel (?view=clip), clip/meeting tab (#section=clip|meeting),
  // workspace deep links (?/#workspace=library|personal|agents|mail), or restore the user's last opened workspace.
  if (wantsInitialCustom) {
    if (isClipSectionRequest()) {
      sessionStorage.setItem('siling.pendingSection', 'clip')
    } else if (isMeetingSectionRequest()) {
      sessionStorage.setItem('siling.pendingSection', 'meeting')
    } else if (isScratchpadSectionRequest()) {
      sessionStorage.setItem('siling.pendingSection', 'scratchpad')
    }
    const targetPanel = initialMode === 'agents' ? agentsPanel : initialMode === 'mail' ? mailPanel : panel
    const initialTargetWorkspace = initialMode === 'personal' ? 'personal' : 'library'
    const tryAutoOpen = () => {
      if (autoRestored) return true
      try {
        if (targetPanel === panel) {
          pendingPanelWorkspace = initialTargetWorkspace
          setActiveWorkspace(initialTargetWorkspace)
        }
        syncShellChrome(true)
        syncWorkspaceHash(initialMode)
        ctx.layout.selectPanel(targetPanel)
        autoRestored = true
        return true
      } catch {
        return false
      }
    }
    queueMicrotask(() => {
      if (!tryAutoOpen()) {
        const off = ctx.slots.subscribe('main', () => {
          if (tryAutoOpen()) off()
        })
        ctx.effect(() => off)
      }
    })
  }
  // Persistent top-bar three-way switcher inside ordinary DSH conversations (both blank hero and active chats).
  ctx.slots.inject('conversation.header.leading', () =>
    ctx.slots.register(
      { name: 'conversation.header.leading' },
      function OrdinaryWorkspaceSwitcher({ useSessions }) {
        const sessionId = useSessions(
          (s) => Object.values(s.byId).find((row) => row.retainedBy?.mainView > 0)?.id,
        )
        return (
          <WorkspaceSwitcher
            active="ordinary"
            onOrdinary={() => {}}
            onLibrary={() => openDesk(sessionId, { restore: true })}
            onAgents={() => openAgents()}
            onMail={() => openMail()}
            onPersonal={() => openPersonal(sessionId)}
            compact
          />
        )
      },
    ),
  )
  ctx.slots.inject('conversation.session.header.utilities', () =>
    ctx.slots.register(
      { name: 'conversation.session.header.utilities', id: 'siling-workspace-update', order: -10 },
      function OrdinaryWorkspaceUpdate() {
        return <WorkspaceUpdateButton />
      },
    ),
  )
  // Expose Library, Unified Agent, Mail, and Personal Manager inside DSH's native sidebar panel list.
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: panel,
        order: -10,
        label: 'Library 工作台',
      },
      function LibrarySidebarPanelIcon({ size = 16 }) {
        return <WorkspaceIcon kind="library" size={size} />
      },
    ),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: agentsPanel,
        order: -9,
        label: 'Agent 工作台',
      },
      function AgentsSidebarPanelIcon({ size = 16 }) {
        return <WorkspaceIcon kind="agents" size={size} />
      },
    ),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: mailPanel,
        order: -8,
        label: '邮件工作台',
      },
      function MailSidebarPanelIcon({ size = 16 }) {
        return <WorkspaceIcon kind="mail" size={size} />
      },
    ),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: personalPanel,
        order: -7,
        label: '个人管理',
      },
      function PersonalSidebarPanelIcon({ size = 16 }) {
        return <WorkspaceIcon kind="personal" size={size} />
      },
    ),
  )
  // Leave the built-in main.conversation completely owned by DSH. Its home
  // frame supplies the mode chooser alongside the native composer and picker.
  ctx.slots.inject('conversation.hero.frame', () =>
    ctx.slots.register(
      {
        name: 'conversation.hero.frame',
        id: 'library-mode',
        children: { 'siling.mode-entry': { kind: 'single', scope: 'session-maybe' } },
      },
      ({ hero, children, renderSlot }) => (
        <>
          {renderSlot('siling.mode-entry', { hero })}
          {children}
        </>
      ),
    ),
  )
  ctx.slots.inject('siling.mode-entry', () =>
    ctx.slots.register(
      { name: 'siling.mode-entry' },
      function ModeEntry({ hero, sessionId, useSessions, usePanelInfo }) {
        const active = usePanelInfo((s) => s.activePanelId)
        const blank = useSessions((s) => (sessionId ? s.byId[sessionId]?.blank : undefined))
        const seenClipFocus = useRef(null)
        const seenMeetingFocus = useRef(null)
        useEffect(() => {
          if (active !== null) return
          let alive = true
          const checkClipFocus = () => {
            fetch('api/siling.clip', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ session: guest, op: 'view' }),
            })
              .then((r) => (r.ok ? r.json() : null))
              .then((res) => {
                if (!alive || !res || typeof res.focusSeq !== 'number') return
                if (seenClipFocus.current !== null && res.focusSeq > seenClipFocus.current) {
                  sessionStorage.setItem('siling.pendingSection', 'clip')
                  openDesk(sessionId, { restore: true })
                }
                seenClipFocus.current = res.focusSeq
              })
              .catch(() => {})
            fetch('api/siling.meeting', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ session: guest, op: 'recordStatus' }),
            })
              .then((r) => (r.ok ? r.json() : null))
              .then((res) => {
                if (!alive || !res || typeof res.focusSeq !== 'number') return
                if (seenMeetingFocus.current !== null && res.focusSeq > seenMeetingFocus.current) {
                  sessionStorage.setItem('siling.pendingSection', 'meeting')
                  openDesk(sessionId, { restore: true })
                }
                seenMeetingFocus.current = res.focusSeq
              })
              .catch(() => {})
          }
          checkClipFocus()
          window.addEventListener('focus', checkClipFocus)
          return () => {
            alive = false
            window.removeEventListener('focus', checkClipFocus)
          }
        }, [active, sessionId])
        useEffect(() => {
          if (active !== null) return
          if (ordinaryClickedAt && Date.now() - ordinaryClickedAt < 1500) {
            if (sessionId) localStorage.setItem(modeKey(sessionId), 'chat')
            return
          }
          if (isStandalonePopup() || isClipSectionRequest() || isMeetingSectionRequest() || isScratchpadSectionRequest()) {
            if (isClipSectionRequest()) sessionStorage.setItem('siling.pendingSection', 'clip')
            else if (isMeetingSectionRequest()) sessionStorage.setItem('siling.pendingSection', 'meeting')
            else if (isScratchpadSectionRequest()) sessionStorage.setItem('siling.pendingSection', 'scratchpad')
            openDesk(sessionId, { restore: true })
            return
          }
          if (!autoRestored) {
            if (initialMode === 'agents') openAgents()
            else if (initialMode === 'mail') openMail()
            else if (initialMode === 'personal') openPersonal(sessionId)
            else openDesk(sessionId, { restore: true })
            return
          }
          if (sessionId && !ctx.sessions.retainInfo(sessionId).getSnapshot().retainedBy.mainView) return
          if (resume === 'personal:' + (sessionId || guest)) {
            openPersonal(sessionId)
            return
          }
          if (resume === (sessionId || guest)) {
            openDesk(sessionId, { restore: true })
            return
          }
          if (!sessionId || blank !== false) return
          const saved = localStorage.getItem(modeKey(sessionId))
          if (saved === 'personal' || (!saved && /^siling-personal-(?:general-)?[a-f0-9-]{36}$/.test(sessionId))) {
            openPersonal(sessionId)
            return
          }
          if (
            saved === 'library' ||
            (!saved &&
              (PAPER_SESSION_RE.test(sessionId) ||
                /^siling-(journal|notes|news|clip|meeting|survey)-[a-f0-9-]{36}$/.test(sessionId) ||
                libraryChatKind(sessionId)))
          )
            openDesk(sessionId)
        }, [active, sessionId, blank])
        return null
      },
    ),
  )
  // Standalone Quick Chat popup (`?view=quick-chat`): mount directly in `shell.overlay`
  // so it renders full-bleed immediately in fresh macOS WKWebViews even before any DSH
  // workspace is selected, immune to DSH boot session/panel resets and topbar padding.
  if (isQuickChatPopup()) {
    ctx.slots.inject('shell.overlay', () =>
      ctx.slots.register(
        {
          name: 'shell.overlay',
          id: 'siling-quick-chat-standalone',
          order: 200,
        },
        function QuickChatStandaloneOverlay() {
          useEffect(() => {
            syncShellChrome(true)
            return () => syncShellChrome(false)
          }, [])
          return (
            <div className="lw-root qchat-popup-root" data-library-workspace data-quick-chat-popup="true">
              <QuickChatView />
            </div>
          )
        },
      ),
    )
  }
  if (isScratchpadPopup()) {
    ctx.slots.inject('shell.overlay', () =>
      ctx.slots.register(
        {
          name: 'shell.overlay',
          id: 'siling-scratchpad-standalone',
          order: 200,
        },
        function ScratchpadStandaloneOverlay() {
          useEffect(() => {
            syncShellChrome(true)
            return () => syncShellChrome(false)
          }, [])
          return (
            <div className="lw-root sp-popup-root" data-library-workspace data-scratchpad-popup="true">
              <ScratchpadView binding={guest} compact />
            </div>
          )
        },
      ),
    )
  }
  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: panel,
        children: {
          'siling.agent-chat': { kind: 'single', scope: 'session' },
        },
      },
      function LibraryPanel(props) {
        const sessionId = props.useSessions(
          (s) => Object.values(s.byId).find((row) => row.retainedBy?.mainView > 0)?.id,
        )
        const [wsKind, setWsKind] = useState(() => activeWorkspace)
        useEffect(() => {
          setWsKind(activeWorkspace)
          workspaceListeners.add(setWsKind)
          return () => workspaceListeners.delete(setWsKind)
        }, [])
        useEffect(() => {
          sessionStorage.setItem(resumeKey, (wsKind === 'personal' ? 'personal:' : '') + (sessionId || guest))
        }, [sessionId, wsKind])
        if (isQuickChatPopup() || isScratchpadPopup()) {
          return null
        }
        if (isClipPopup()) {
          return (
            <PromptInspectorProvider>
              <div className="lw-root qc-popup-root" data-library-workspace data-clip-popup="true">
                <ClipView
                  binding={guest}
                  ctx={ctx}
                  SessionProvider={props.SessionProvider}
                  renderSlot={props.renderSlot}
                  compact
                />
              </div>
            </PromptInspectorProvider>
          )
        }
        return (
          <PromptInspectorProvider>
            <AgentWorkspace
              workspaceKind={wsKind}
              ctx={ctx}
              useSessions={props.useSessions}
              useWorkspaces={props.useWorkspaces}
              SessionProvider={props.SessionProvider}
              renderSlot={props.renderSlot}
              historyChat={wsKind === 'library' && libraryChatKind(sessionId) ? sessionId : ''}
              onOpenInAgentBase={(sessionKey) => openAgents({ sessionKey })}
              onOpenSettings={() => openUnifiedSettings('runtimes', wsKind === 'personal' ? 'personal' : 'library')}
            >
              {wsKind === 'personal' ? (
                <WorkspaceErrorBoundary title="个人管家渲染出错" resetKey={wsKind}>
                  <PersonalDesk
                    binding={guest}
                    ctx={ctx}
                    ordinary={() => ordinary(sessionId)}
                    onLibrary={() => openDesk(sessionId, { restore: true })}
                    onAgents={() => openAgents()}
                    onMail={() => openMail()}
                    SessionProvider={props.SessionProvider}
                    renderSlot={props.renderSlot}
                  />
                </WorkspaceErrorBoundary>
              ) : (
                <WorkspaceErrorBoundary title="Library 工作台渲染出错" resetKey={[wsKind, sessionId || guest]}>
                  <ResearchDesk
                    key={sessionId || guest}
                    workspaceSession={sessionId || guest}
                    binding={guest}
                    ctx={ctx}
                    ordinary={() => ordinary(sessionId)}
                    onAgents={() => openAgents()}
                    onMail={() => openMail()}
                    onPersonal={() => openPersonal(sessionId)}
                    SessionProvider={props.SessionProvider}
                    renderSlot={props.renderSlot}
                  />
                </WorkspaceErrorBoundary>
              )}
            </AgentWorkspace>
          </PromptInspectorProvider>
        )
      },
    ),
  )
  // Independent Unified Agent Workspace panel (completely isolated from Library floating chat).
  // Register the `main` panel key so `ctx.layout.selectPanel(agentsPanel)` stays authoritative,
  // while keeping `<UnifiedAgentWorkspace>` persistently mounted in `shell.overlay` (hidden via
  // CSS `display: none` once first mounted) so switching between Library and Agent 工作台 is
  // instantaneous (<16ms) with zero reload spinner or lost session/SSE state.
  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: agentsPanel,
      },
      function UnifiedAgentsPanelPlaceholder() {
        return null
      },
    ),
  )
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'unified-agent-workspace-keepalive',
        order: -100,
      },
      function UnifiedAgentsKeepAliveHost(props) {
        const activePanelId = props.usePanelInfo((s) => s.activePanelId)
        const sessionId = props.useSessions(
          (s) => Object.values(s.byId).find((row) => row.retainedBy?.mainView > 0)?.id,
        )
        const isActive = activePanelId === agentsPanel
        const [everMounted, setEverMounted] = useState(isActive)
        const seenAgentsFocusRef = useRef(null)
        useEffect(() => {
          if (isActive && !everMounted) setEverMounted(true)
        }, [isActive, everMounted])
        useEffect(() => {
          if (isStandalonePopup()) return undefined
          let alive = true
          const checkAgentsFocus = () => {
            fetch('api/uaw.rpc', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ op: 'ui.focusStatus' }),
            })
              .then((r) => (r.ok ? r.json() : null))
              .then((res) => {
                if (!alive || !res || typeof res.focusSeq !== 'number') return
                const prev = seenAgentsFocusRef.current
                const isFreshBootTrigger =
                  prev === null &&
                  res.focusSeq > 0 &&
                  typeof res.focusAt === 'number' &&
                  Date.now() - res.focusAt < 15_000
                if ((prev !== null && res.focusSeq > prev) || isFreshBootTrigger) {
                  openAgents({ sessionKey: res.sessionKey || '' })
                }
                seenAgentsFocusRef.current = res.focusSeq
              })
              .catch(() => {})
          }
          const onVisibility = () => {
            if (document.visibilityState === 'visible') checkAgentsFocus()
          }
          checkAgentsFocus()
          window.addEventListener('focus', checkAgentsFocus)
          document.addEventListener('visibilitychange', onVisibility)
          return () => {
            alive = false
            window.removeEventListener('focus', checkAgentsFocus)
            document.removeEventListener('visibilitychange', onVisibility)
          }
        }, [])
        if (!everMounted) return null
        return (
          <div
            className="uaw-keepalive-layer"
            data-uaw-keepalive
            data-uaw-active={isActive ? 'true' : 'false'}
            aria-hidden={!isActive || undefined}
            style={{
              position: 'absolute',
              inset: 0,
              display: isActive ? 'flex' : 'none',
              flexDirection: 'column',
              background: 'var(--dsw-alias-bg-base)',
              zIndex: 1,
              pointerEvents: isActive ? 'auto' : 'none',
            }}
          >
            <WorkspaceErrorBoundary title="Agent 工作台渲染出错" resetKey={isActive}>
              <UnifiedAgentWorkspace
                ctx={ctx}
                isActive={isActive}
                onOrdinary={() => ordinary(sessionId)}
                onLibrary={() => openDesk(sessionId, { restore: true })}
                onMail={() => openMail()}
                onPersonal={() => openPersonal(sessionId)}
              />
            </WorkspaceErrorBoundary>
          </div>
        )
      },
    ),
  )
  // Independent Top-Level Mail Workspace panel (keep-alive mounted in `shell.overlay` for instant switching).
  ctx.slots.inject('main', () =>
    ctx.slots.register(
      {
        name: 'main',
        key: mailPanel,
      },
      function MailPanelPlaceholder() {
        return null
      },
    ),
  )
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'mail-workspace-keepalive',
        order: -99,
      },
      function MailKeepAliveHost(props) {
        const activePanelId = props.usePanelInfo((s) => s.activePanelId)
        const sessionId = props.useSessions(
          (s) => Object.values(s.byId).find((row) => row.retainedBy?.mainView > 0)?.id,
        )
        const isActive = activePanelId === mailPanel
        const [everMounted, setEverMounted] = useState(isActive)
        const seenMailFocusRef = useRef(null)
        useEffect(() => {
          if (isActive && !everMounted) setEverMounted(true)
        }, [isActive, everMounted])
        // Listen for desktop floating-dock "open mail" focus triggers without eagerly booting MailHub on cold start
        useEffect(() => {
          if (isStandalonePopup()) return undefined
          let alive = true
          const onFocusWorkspace = (e) => {
            openMail({ threadId: e?.detail?.threadId || '' })
          }
          const checkMailFocus = () => {
            fetch('api/mail.rpc', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ op: 'badge' }),
            })
              .then((r) => (r.ok ? r.json() : null))
              .then((res) => {
                if (!alive || !res || typeof res.focusSeq !== 'number') return
                const prev = seenMailFocusRef.current
                const isFreshBootTrigger =
                  prev === null &&
                  res.focusSeq > 0 &&
                  typeof res.focusAt === 'number' &&
                  Date.now() - res.focusAt < 15_000
                if ((prev !== null && res.focusSeq > prev) || isFreshBootTrigger) {
                  openMail({ threadId: res.focusThreadId || '' })
                }
                seenMailFocusRef.current = res.focusSeq
              })
              .catch(() => {})
          }
          const onVisibility = () => {
            if (document.visibilityState === 'visible') checkMailFocus()
          }
          window.addEventListener('mail:focus-workspace', onFocusWorkspace)
          window.addEventListener('focus', checkMailFocus)
          document.addEventListener('visibilitychange', onVisibility)
          return () => {
            alive = false
            window.removeEventListener('mail:focus-workspace', onFocusWorkspace)
            window.removeEventListener('focus', checkMailFocus)
            document.removeEventListener('visibilitychange', onVisibility)
          }
        }, [])
        if (!everMounted) return null
        return (
          <div
            className="mail-keepalive-layer"
            data-mail-keepalive
            data-mail-active={isActive ? 'true' : 'false'}
            aria-hidden={!isActive || undefined}
            style={{
              position: 'absolute',
              inset: 0,
              display: isActive ? 'flex' : 'none',
              flexDirection: 'column',
              background: 'var(--dsw-alias-bg-base)',
              zIndex: 1,
              pointerEvents: isActive ? 'auto' : 'none',
            }}
          >
            <WorkspaceErrorBoundary title="邮件工作台渲染出错" resetKey={isActive}>
              <MailWorkspace
                ctx={ctx}
                isActive={isActive}
                onOrdinary={() => ordinary(sessionId)}
                onLibrary={() => openDesk(sessionId, { restore: true })}
                onAgents={() => openAgents()}
                onPersonal={() => openPersonal(sessionId)}
                onOpenInAgentBase={(sessionKey) => openAgents({ sessionKey })}
                onOpenSettings={() => openUnifiedSettings('runtimes', 'mail')}
              />
            </WorkspaceErrorBoundary>
          </div>
        )
      },
    ),
  )
  // Single Global Unified Settings Center mounted once in `shell.overlay` so EVERY workspace
  // opens the exact same modal right over the active workspace without jumping tabs.
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'unified-settings-host',
        order: 500,
      },
      function GlobalUnifiedSettingsSlot(props) {
        return (
          <UnifiedSettingsHost
            ctx={ctx}
            guest={guest}
            renderFactorySlot={props.renderFactorySlot}
            getCurrentWorkspace={getCurrentWorkspace}
            onOpenAgents={(opts) => openAgents(opts)}
          />
        )
      },
    ),
  )
  ctx.slots.inject('siling.agent-chat', () =>
    ctx.slots.register({ name: 'siling.agent-chat' }, (props) =>
      props.renderFactorySlot('conversation.content', {
        variant: 'embedded',
        phase: 'active',
        hero: false,
        onWorkspaceSelected: (id, adopt) => ctx.uiWorkspace.openWorkspace(id, adopt),
      }),
    ),
  )
}
