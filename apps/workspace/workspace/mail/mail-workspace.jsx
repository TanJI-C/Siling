/**
 * Mail Workspace — Independent Top-Level Multi-Account Foxmail + Agent Chat Native Workspace.
 *
 * Layout:
 * - Fixed 44px top bar aligned pixel-for-pixel with `Library` and `Agent 工作台`
 * - Pane 1 (Left, resizable): Unified Foxmail views + collapsible per-account folder trees (Gmail / University / QQ / Custom)
 * - Pane 2 (Middle, resizable): Filterable thread list + batch actions + Agent Triage Proposal review card
 * - Pane 3 (Center, flex): Sandboxed Thread Reader / Compose & AI-Draft Editor / Zero-Account Onboarding
 * - Pane 4 (Right, collapsible/resizable): Native DSH Agent Chat bound to current thread or global multi-account assistant
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AgentChatWindow } from '../../agent-chat-window/index.mjs'
import { subscribeWorkspaceUpdates, uawRpc } from '../agents/uaw-api.mjs'
import { WorkspaceSwitcher, WorkspaceSettingsButton, openWorkspaceSettings } from '../shell/workbench.jsx'
import { AccountModal, ExportNoteModal } from './mail-modals.jsx'
import { MailComposer, MailThreadReader } from './mail-reader.jsx'
import {
  connectMailStream,
  formatAccountStatusTooltip,
  formatAddrShort,
  formatMailDate,
  getCachedMailBootstrap,
  mailRpc,
  patchCachedMailBootstrap,
  prefetchMailBootstrap,
} from './mail-api.mjs'

const SIDEBAR_W_KEY = 'mail.sidebar.width.v1'
const LIST_W_KEY = 'mail.list.width.v1'

function readNum(key, fallback, min, max) {
  try {
    const v = Number(localStorage.getItem(key))
    if (Number.isFinite(v) && v >= min && v <= max) return v
  } catch {
    // ignore
  }
  return fallback
}

const UNIFIED_NAV = [
  { role: 'inbox', label: '全部收件箱', icon: '📥', badgeKey: 'inboxUnread', muted: false },
  { role: 'unread', label: '未读邮件', icon: '●', badgeKey: 'unreadTotal', muted: false },
  { role: 'starred', label: '星标邮件', icon: '★', badgeKey: 'starredTotal', muted: true },
  { role: 'drafts', label: '草稿箱', icon: '✎', badgeKey: 'draftsTotal', muted: true },
  { role: 'sent', label: '已发送', icon: '↗', badgeKey: 'sentTotal', muted: true },
  { role: 'archive', label: '已归档', icon: '▤', badgeKey: 'archiveTotal', muted: true },
  { role: 'trash', label: '废纸篓', icon: '🗑', badgeKey: 'trashTotal', muted: true },
  { role: 'all', label: '全部邮件', icon: '✉', badgeKey: 'allTotal', muted: true },
]

const ROLE_ICONS = {
  inbox: '📥',
  starred: '★',
  drafts: '✎',
  sent: '↗',
  archive: '▤',
  junk: '⊘',
  trash: '🗑',
  custom: '▸',
}

const TRIAGE_OP_LABELS = {
  mark_read: '标为已读',
  mark_unread: '标为未读',
  star: '加星标',
  unstar: '取消星标',
  archive: '归档',
  trash: '移至废纸篓',
  add_label: '打标签',
}

const MAIL_THREAD_QUICK_ACTIONS = [
  {
    id: 'mail-summarize-thread',
    label: '✦ 总结要点 & DDL',
    mode: 'send',
    prompt:
      '读完整往来邮件，总结核心结论、待办与截止时间、需要回复的问题。',
  },
  {
    id: 'mail-draft-reply',
    label: '✦ AI 拟礼貌回复',
    mode: 'send',
    prompt:
      '拟一封得体清晰的回复草稿（匹配原邮件语言），简述思路，不擅自承诺。',
  },
  {
    id: 'mail-extract-note',
    label: '✦ 转存研究笔记',
    mode: 'send',
    prompt:
      '提炼邮件要点，适合时用 extract_to_note 转存普通笔记/外部资料。',
  },
  {
    id: 'mail-extract-personal',
    label: '✦ 提取 DDL 至个人管家',
    mode: 'send',
    prompt:
      '从这封邮件中提取明确的截止日期、会议安排或需要跟进的承诺，用 propose_personal_task 推送提案到个人管家供我确认。',
  },
]

const MAIL_GLOBAL_QUICK_ACTIONS = [
  {
    id: 'mail-summarize-unread',
    label: '✦ 汇总全部未读重点',
    mode: 'send',
    prompt:
      '汇总全部邮箱近期未读，按紧急/DDL、学术工作重点、通知/可归档分类。',
  },
  {
    id: 'mail-propose-triage',
    label: '✦ 给出批量整理建议',
    mode: 'send',
    prompt:
      '为近期低优先级未读通知提出批量已读/归档提案。',
  },
  {
    id: 'mail-find-ddl',
    label: '✦ 查找 DDL 与会议',
    mode: 'send',
    prompt:
      '跨邮箱查近期截止、审稿、会议、面试和邀请，列时间与对应邮箱。',
  },
]

export function MailWorkspace({
  ctx,
  isActive = true,
  onOrdinary,
  onLibrary,
  onAgents,
  onPersonal,
  onOpenInAgentBase,
  onOpenSettings,
}) {
  const cached = getCachedMailBootstrap()
  const [bootstrap, setBootstrap] = useState(cached)
  const [loadingBoot, setLoadingBoot] = useState(!cached)
  const [bootError, setBootError] = useState('')

  // Navigation & filter state
  const [nav, setNav] = useState({ accountId: '', folderId: '', folderRole: 'inbox', label: '全部收件箱' })
  const [searchInput, setSearchInput] = useState('')
  const [query, setQuery] = useState('')
  const [quickFilter, setQuickFilter] = useState('all') // 'all' | 'unread' | 'starred' | 'attachments'
  const [expandedAccounts, setExpandedAccounts] = useState({})

  // Thread list & active thread / composer
  const [threadPage, setThreadPage] = useState({ total: 0, items: [] })
  const [loadingList, setLoadingList] = useState(false)
  const [selectedThreadId, setSelectedThreadId] = useState('')
  const [activeThread, setActiveThread] = useState(null)
  const [loadingThread, setLoadingThread] = useState(false)
  const [allowRemoteImages, setAllowRemoteImages] = useState(false)
  const [checkedThreadIds, setCheckedThreadIds] = useState(() => new Set())

  // Composer / Drafts / Modals
  const [activeDraft, setActiveDraft] = useState(null)
  const [accountModal, setAccountModal] = useState({ open: false, account: null, presetId: '' })
  const [exportModalOpen, setExportModalOpen] = useState(false)

  // Unified Agent Chat Window state (managed by AgentChatWindowPlugin)
  const hostRef = useRef(null)
  const chatWinRef = useRef(null)
  const contextSeqRef = useRef(0)
  const [chatLayout, setChatLayout] = useState({ open: false, mode: 'floating', docked: false, dockWidth: 440 })
  const [chatMode, setChatMode] = useState('global')
  const [globalSessionId, setGlobalSessionId] = useState(() => `siling-mail-global-${crypto.randomUUID()}`)
  const [threadSessions, setThreadSessions] = useState({})
  const [excerpts, setExcerpts] = useState([])

  // Pane widths & resizing
  const [sidebarW, setSidebarW] = useState(() => readNum(SIDEBAR_W_KEY, 224, 170, 340))
  const [listW, setListW] = useState(() => readNum(LIST_W_KEY, 336, 250, 520))
  const [resizing, setResizing] = useState(false)
  const [syncingAll, setSyncingAll] = useState(false)
  const [reconnectingIds, setReconnectingIds] = useState(() => new Set())
  const [retryTick, setRetryTick] = useState(0)
  const [toast, setToast] = useState('')

  const activeThreadSessionId = useMemo(() => {
    if (!activeThread?.threadId) return ''
    if (threadSessions[activeThread.threadId]) return threadSessions[activeThread.threadId]
    const clean = activeThread.threadId.replace(/[^a-z0-9]/gi, '').slice(0, 16) || 't'
    return `siling-mail-thread-${clean}-${crypto.randomUUID()}`
  }, [activeThread?.threadId, threadSessions])

  useEffect(() => {
    if (activeThread?.threadId && activeThreadSessionId && !threadSessions[activeThread.threadId]) {
      setThreadSessions((prev) =>
        prev[activeThread.threadId] ? prev : { ...prev, [activeThread.threadId]: activeThreadSessionId },
      )
    }
  }, [activeThread?.threadId, activeThreadSessionId, threadSessions])

  const syncMailChatContext = useCallback(
    async (explicitSessionId = '') => {
      const sid =
        explicitSessionId ||
        (chatMode === 'thread' && activeThreadSessionId ? activeThreadSessionId : globalSessionId)
      if (!sid) return
      const version = ++contextSeqRef.current
      try {
        await mailRpc('chat.context', {
          sessionId: sid,
          context: {
            version,
            accountId: nav.accountId || '',
            folderRole: nav.folderRole || 'inbox',
            folderId: nav.folderId || '',
            threadId: activeThread?.threadId || '',
            messageId: activeThread?.messages?.[activeThread.messages.length - 1]?.id || '',
            query: query || '',
            excerpts,
          },
        })
      } catch {}
    },
    [chatMode, activeThreadSessionId, globalSessionId, nav.accountId, nav.folderRole, nav.folderId, activeThread?.threadId, activeThread?.messages, query, excerpts],
  )

  useEffect(() => {
    void syncMailChatContext()
  }, [syncMailChatContext])

  const searchRef = useRef(null)
  const toastTimer = useRef(null)
  const listReqSeqRef = useRef(0)
  const openReqRef = useRef({ seq: 0, abort: null })
  const threadCacheRef = useRef(new Map()) // `${threadId}:${allowImages ? '1' : '0'}` -> thread

  const cacheThread = useCallback((thread, allowImages = false) => {
    if (!thread?.threadId) return
    const key = `${thread.threadId}:${allowImages ? '1' : '0'}`
    const map = threadCacheRef.current
    if (map.has(key)) map.delete(key)
    map.set(key, thread)
    while (map.size > 24) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }, [])

  const invalidateThreadCache = useCallback((threadId = '') => {
    const map = threadCacheRef.current
    if (!threadId) {
      map.clear()
      return
    }
    map.delete(`${threadId}:0`)
    map.delete(`${threadId}:1`)
  }, [])

  useEffect(() => () => openReqRef.current.abort?.abort(), [])

  const showToast = useCallback((msg) => {
    setToast(msg)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(''), 3200)
  }, [])

  const loadBootstrap = useCallback(async (force = false) => {
    try {
      const data = await prefetchMailBootstrap({ force })
      setBootstrap(data)
      setBootError('')
      return data
    } catch (err) {
      setBootError(err?.message || '无法连接邮件服务')
      return null
    } finally {
      setLoadingBoot(false)
    }
  }, [])

  const loadThreads = useCallback(
    async (override = {}) => {
      const targetNav = override.nav || nav
      const targetQuery = override.query !== undefined ? override.query : query
      const targetFilter = override.quickFilter || quickFilter

      if (targetNav.folderRole === 'drafts' && !targetNav.folderId) {
        const res = await mailRpc('drafts.list', { status: 'draft', accountId: targetNav.accountId || '' })
        patchCachedMailBootstrap((prev) => ({ ...prev, drafts: res.drafts }))
        setBootstrap((prev) => (prev ? { ...prev, drafts: res.drafts } : prev))
        return
      }

      const reqSeq = ++listReqSeqRef.current
      setLoadingList(true)
      try {
        const res = await mailRpc('threads.list', {
          accountId: targetNav.accountId || '',
          folderId: targetNav.folderId || '',
          folderRole: targetNav.folderId ? '' : targetNav.folderRole || 'inbox',
          query: targetQuery,
          unreadOnly: targetFilter === 'unread',
          starredOnly: targetFilter === 'starred',
          hasAttachments: targetFilter === 'attachments',
          limit: 60,
          offset: 0,
        })
        if (listReqSeqRef.current !== reqSeq) return
        setThreadPage(res)
      } catch (err) {
        if (listReqSeqRef.current === reqSeq) {
          showToast(err?.message || '加载邮件列表失败')
        }
      } finally {
        if (listReqSeqRef.current === reqSeq) {
          setLoadingList(false)
        }
      }
    },
    [nav, query, quickFilter, showToast],
  )

  const openThread = useCallback(
    async (threadId, { allowImages = false, markRead = true } = {}) => {
      openReqRef.current.abort?.abort()
      const reqSeq = ++openReqRef.current.seq

      if (!threadId) {
        openReqRef.current.abort = null
        setSelectedThreadId('')
        setActiveThread(null)
        setLoadingThread(false)
        return
      }

      const controller = typeof AbortController === 'function' ? new AbortController() : null
      openReqRef.current.abort = controller

      setActiveDraft(null)
      setSelectedThreadId(threadId)
      setAllowRemoteImages(allowImages)

      const cacheKey = `${threadId}:${allowImages ? '1' : '0'}`
      const cachedThread = threadCacheRef.current.get(cacheKey)
      if (cachedThread) {
        const optimistic =
          markRead && cachedThread.unreadCount > 0
            ? {
                ...cachedThread,
                unreadCount: 0,
                messages: (cachedThread.messages || []).map((m) => (m.isRead ? m : { ...m, isRead: true })),
              }
            : cachedThread
        setActiveThread(optimistic)
        setLoadingThread(false)
      } else {
        setLoadingThread(true)
      }

      if (markRead) {
        setThreadPage((prev) => {
          const target = prev.items.find((it) => it.threadId === threadId)
          if (!target || !target.isUnread) return prev
          return {
            ...prev,
            items: prev.items.map((it) =>
              it.threadId === threadId ? { ...it, isUnread: false, unreadCount: 0 } : it,
            ),
          }
        })
      }

      try {
        const res = await mailRpc(
          'thread.get',
          { threadId, allowRemoteImages: allowImages, markRead },
          controller?.signal,
        )
        if (openReqRef.current.seq !== reqSeq) return
        if (res.thread) {
          cacheThread(res.thread, allowImages)
        }
        setActiveThread(res.thread || null)
        if (res.thread && chatLayout.open && chatMode === 'global') {
          setChatMode('thread')
        }
      } catch (err) {
        if (err?.name === 'AbortError' || openReqRef.current.seq !== reqSeq) return
        if (!cachedThread) {
          showToast(err?.message || '读取邮件失败')
        }
      } finally {
        if (openReqRef.current.seq === reqSeq) {
          openReqRef.current.abort = null
          setLoadingThread(false)
        }
      }
    },
    [cacheThread, chatLayout.open, chatMode, showToast],
  )

  const loadThreadsRef = useRef(loadThreads)
  loadThreadsRef.current = loadThreads
  const openThreadRef = useRef(openThread)
  openThreadRef.current = openThread
  const showToastRef = useRef(showToast)
  showToastRef.current = showToast

  // Honor deep-link / desktop floating-dock thread jump requests
  useEffect(() => {
    const consumePending = () => {
      try {
        const tid = sessionStorage.getItem('mail.pendingThread')
        if (tid) {
          sessionStorage.removeItem('mail.pendingThread')
          void openThreadRef.current(tid)
        }
      } catch {}
    }
    if (bootstrap) consumePending()
    const onFocusThread = (e) => {
      const tid = e?.detail?.threadId
      if (tid) {
        try {
          sessionStorage.removeItem('mail.pendingThread')
        } catch {}
        void openThreadRef.current(tid)
      }
    }
    window.addEventListener('mail:focus-thread', onFocusThread)
    return () => window.removeEventListener('mail:focus-thread', onFocusThread)
  }, [Boolean(bootstrap)])

  // Initial bootstrap + persistent SSE real-time subscription (stable across folder/filter switches)
  useEffect(() => {
    let alive = true
    let disconnect = null
    void loadBootstrap(false).then((data) => {
      if (!alive || !data) return
      disconnect = connectMailStream({
        since: data.seq || 0,
        onEvent(ev) {
          if (!alive) return
          if (ev.type === 'account.health' && ev.account) {
            setBootstrap((prev) => {
              if (!prev?.accounts) return prev
              const nextAccounts = prev.accounts.map((a) => (a.id === ev.account.id ? ev.account : a))
              return { ...prev, accounts: nextAccounts }
            })
            patchCachedMailBootstrap((prev) => {
              if (!prev?.accounts) return prev
              return { ...prev, accounts: prev.accounts.map((a) => (a.id === ev.account.id ? ev.account : a)) }
            })
          } else if (ev.type === 'account.updated' || ev.type === 'account.oauth.completed' || ev.type === 'sync.completed' || ev.type === 'sync.error' || ev.type === 'sync.started') {
            void loadBootstrap(true)
            if (ev.type === 'sync.completed') {
              invalidateThreadCache()
              void loadThreadsRef.current()
              if (ev.stats?.messagesFetched > 0) {
                showToastRef.current(`同步完成：新增 ${ev.stats.messagesFetched} 封邮件`)
              }
            }
          } else if (ev.type === 'mail.new') {
            if (ev.counts) {
              setBootstrap((prev) => (prev ? { ...prev, counts: ev.counts } : prev))
              patchCachedMailBootstrap((prev) => ({ ...prev, counts: ev.counts }))
            }
            invalidateThreadCache()
            void loadBootstrap(true)
            void loadThreadsRef.current()
            const fromLabel = ev.latest?.fromName || ev.latest?.fromAddress || ''
            const subj = ev.latest?.subject || ''
            if (subj || fromLabel) {
              const suffix = ev.newCount > 1 ? ` 等 ${ev.newCount} 封` : ''
              showToastRef.current(`✉ 新邮件：${fromLabel ? `${fromLabel} — ` : ''}${subj}${suffix}`)
            }
          } else if (ev.type === 'mail.focus') {
            try {
              window.dispatchEvent(
                new CustomEvent('mail:focus-workspace', { detail: { threadId: ev.threadId || '' } }),
              )
            } catch {}
            if (ev.threadId) {
              void openThreadRef.current(ev.threadId)
            }
          } else if (ev.type === 'account.deleted') {
            invalidateThreadCache()
            void loadBootstrap(true)
            void loadThreadsRef.current()
          } else if (ev.type === 'messages.changed') {
            if (ev.counts) {
              setBootstrap((prev) => (prev ? { ...prev, counts: ev.counts } : prev))
              patchCachedMailBootstrap((prev) => ({ ...prev, counts: ev.counts }))
            }
            if (ev.kind !== 'flags') {
              invalidateThreadCache()
            }
            void loadBootstrap(true)
            void loadThreadsRef.current()
          } else if (ev.type === 'draft.updated') {
            void loadBootstrap(true)
            if (ev.openInUi && ev.draft) {
              setActiveDraft(ev.draft)
              showToastRef.current(ev.draft.origin === 'agent' ? '✦ AI 已生成回复草稿，请审阅后发送' : '草稿已更新')
            }
          } else if (ev.type === 'draft.sent' || ev.type === 'draft.deleted') {
            invalidateThreadCache()
            void loadBootstrap(true)
            void loadThreadsRef.current()
          } else if (ev.type === 'triage.proposed') {
            void loadBootstrap(true)
            showToastRef.current('✦ AI 提交了邮件批量整理提案，请审阅确认')
          } else if (ev.type === 'triage.resolved') {
            invalidateThreadCache()
            void loadBootstrap(true)
            void loadThreadsRef.current()
          }
        },
      })
    })
    const unsubWs = subscribeWorkspaceUpdates({ workspace: 'mail' }, () => {
      void loadBootstrap(true)
    })
    return () => {
      alive = false
      disconnect?.()
      unsubWs()
    }
  }, [loadBootstrap, invalidateThreadCache])

  // Browser online / tab-visibility wake-up -> proactively verify & heal IMAP keep-alive sessions
  useEffect(() => {
    let hiddenAt = 0
    const onOnline = () => {
      void mailRpc('keepalive.wake', { reason: 'browser-online' })
        .then(() => loadBootstrap(true))
        .catch(() => {})
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now()
      } else if (document.visibilityState === 'visible') {
        const awayMs = hiddenAt ? Date.now() - hiddenAt : 0
        hiddenAt = 0
        if (awayMs >= 45_000) {
          void mailRpc('keepalive.wake', { reason: 'tab-visible' })
            .then(() => loadBootstrap(true))
            .catch(() => {})
        }
      }
    }
    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [loadBootstrap])

  // Keep retry countdown text fresh only while at least one account is actively auto-recovering
  const hasScheduledRetry = useMemo(
    () => (bootstrap?.accounts || []).some((a) => a.keepAlive?.nextRetryAt && a.keepAlive.nextRetryAt > Date.now()),
    [bootstrap?.accounts, retryTick],
  )
  useEffect(() => {
    if (!hasScheduledRetry) return
    const timer = setInterval(() => setRetryTick((t) => t + 1), 3000)
    return () => clearInterval(timer)
  }, [hasScheduledRetry])

  // Reload thread list whenever nav/query/filter changes
  useEffect(() => {
    if (!bootstrap) return
    void loadThreads()
  }, [bootstrap?.accounts?.length, nav, query, quickFilter])

  // Keyboard shortcuts when Mail Workspace is active
  useEffect(() => {
    if (!isActive) return
    const onKeyDown = (e) => {
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.target
      if (target?.closest?.('input, textarea, select, [contenteditable], dialog, .mail-modal, .acw-window')) return

      if (e.key === '/') {
        e.preventDefault()
        searchRef.current?.focus()
      } else if (e.key === 'c') {
        e.preventDefault()
        if (bootstrap?.accounts?.length) {
          setActiveDraft({
            accountId: nav.accountId || bootstrap.accounts[0].id,
            mode: 'new',
            to: [],
            cc: [],
            bcc: [],
            subject: '',
            bodyMarkdown: '',
          })
        }
      } else if (e.key === 'j' || e.key === 'ArrowDown') {
        if (!threadPage.items.length) return
        e.preventDefault()
        const idx = threadPage.items.findIndex((t) => t.threadId === selectedThreadId)
        const next = threadPage.items[Math.min(threadPage.items.length - 1, idx + 1)]
        if (next) void openThread(next.threadId)
      } else if (e.key === 'k' || e.key === 'ArrowUp') {
        if (!threadPage.items.length) return
        e.preventDefault()
        const idx = threadPage.items.findIndex((t) => t.threadId === selectedThreadId)
        const prev = threadPage.items[Math.max(0, idx <= 0 ? 0 : idx - 1)]
        if (prev) void openThread(prev.threadId)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isActive, bootstrap?.accounts, nav.accountId, threadPage.items, selectedThreadId, openThread])

  // Pane drag resize
  function startResize(kind, startX) {
    setResizing(true)
    const startVal = kind === 'sidebar' ? sidebarW : listW
    const onMove = (e) => {
      const dx = e.clientX - startX
      if (kind === 'sidebar') {
        const next = Math.max(170, Math.min(340, startVal + dx))
        setSidebarW(next)
        try { localStorage.setItem(SIDEBAR_W_KEY, String(next)) } catch {}
      } else {
        const next = Math.max(250, Math.min(520, startVal + dx))
        setListW(next)
        try { localStorage.setItem(LIST_W_KEY, String(next)) } catch {}
      }
    }
    const onUp = () => {
      setResizing(false)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  useEffect(() => {
    const onOpenAccountModal = (e) => {
      const account = e?.detail?.account || null
      setAccountModal(account ? { mode: 'edit', account } : { mode: 'add', account: null })
    }
    window.addEventListener('mail:open-account-modal', onOpenAccountModal)
    return () => window.removeEventListener('mail:open-account-modal', onOpenAccountModal)
  }, [])

  function toggleChat() {
    if (chatLayout.open) chatWinRef.current?.close()
    else chatWinRef.current?.open()
  }

  async function handleReconnectAccount(accountId) {
    if (!accountId || reconnectingIds.has(accountId)) return
    setReconnectingIds((prev) => new Set(prev).add(accountId))
    try {
      const res = await mailRpc('account.reconnect', { accountId, sync: true })
      if (res?.account) {
        setBootstrap((prev) =>
          prev?.accounts
            ? { ...prev, accounts: prev.accounts.map((a) => (a.id === res.account.id ? res.account : a)) }
            : prev,
        )
        patchCachedMailBootstrap((prev) =>
          prev?.accounts
            ? { ...prev, accounts: prev.accounts.map((a) => (a.id === res.account.id ? res.account : a)) }
            : prev,
        )
      }
      await loadBootstrap(true)
      await loadThreads()
      showToast('✓ 邮箱连接已恢复并重新激活保活')
    } catch (err) {
      await loadBootstrap(true)
      showToast(`重连失败：${err?.message || err}`)
    } finally {
      setReconnectingIds((prev) => {
        const next = new Set(prev)
        next.delete(accountId)
        return next
      })
    }
  }

  async function handleSyncAll() {
    if (syncingAll) return
    setSyncingAll(true)
    try {
      const res = await mailRpc('sync.all')
      await loadBootstrap(true)
      await loadThreads()
      const okCount = (res.results || []).filter((r) => r.ok).length
      const failCount = (res.results || []).filter((r) => !r.ok).length
      showToast(failCount > 0 ? `同步完成：${okCount} 个成功，${failCount} 个失败` : `已同步全部 ${okCount} 个邮箱`)
    } catch (err) {
      showToast(err?.message || '同步失败')
    } finally {
      setSyncingAll(false)
    }
  }

  async function handleToggleStar(threadOrItem) {
    const ids = threadOrItem.messages ? threadOrItem.messages.map((m) => m.id) : [threadOrItem.latestMessageId]
    const nextStar = !threadOrItem.isStarred
    invalidateThreadCache(threadOrItem.threadId)
    setThreadPage((prev) => ({
      ...prev,
      items: prev.items.map((it) => (it.threadId === threadOrItem.threadId ? { ...it, isStarred: nextStar } : it)),
    }))
    if (activeThread?.threadId === threadOrItem.threadId) {
      setActiveThread((prev) => (prev ? { ...prev, isStarred: nextStar } : prev))
    }
    await mailRpc('messages.flags', { messageIds: ids, isStarred: nextStar, waitForRemote: false })
    void loadThreads()
    void loadBootstrap(true)
  }

  async function handleToggleRead(thread) {
    const ids = thread.messages.map((m) => m.id)
    const markRead = thread.unreadCount > 0
    invalidateThreadCache(thread.threadId)
    setThreadPage((prev) => ({
      ...prev,
      items: prev.items.map((it) =>
        it.threadId === thread.threadId
          ? { ...it, isUnread: !markRead, unreadCount: markRead ? 0 : thread.messages.length }
          : it,
      ),
    }))
    setActiveThread((prev) =>
      prev
        ? {
            ...prev,
            unreadCount: markRead ? 0 : prev.messages.length,
            messages: prev.messages.map((m) => ({ ...m, isRead: markRead })),
          }
        : prev,
    )
    await mailRpc('messages.flags', { messageIds: ids, isRead: markRead, waitForRemote: false })
    void loadThreads()
    void loadBootstrap(true)
  }

  async function handleMoveThread(thread, targetRole) {
    const ids = thread.messages.map((m) => m.id)
    invalidateThreadCache(thread.threadId)
    await mailRpc('messages.move', { messageIds: ids, targetRole })
    showToast(targetRole === 'archive' ? '已归档对话' : '已移至废纸篓')
    setActiveThread(null)
    setSelectedThreadId('')
    void loadThreads()
    void loadBootstrap(true)
  }

  async function handleBatchAction(op) {
    const ids = threadPage.items
      .filter((t) => checkedThreadIds.has(t.threadId))
      .map((t) => t.latestMessageId)
      .filter(Boolean)
    if (!ids.length) return
    invalidateThreadCache()
    if (op === 'read' || op === 'unread') {
      await mailRpc('messages.flags', { messageIds: ids, isRead: op === 'read', waitForRemote: false })
    } else if (op === 'star') {
      await mailRpc('messages.flags', { messageIds: ids, isStarred: true, waitForRemote: false })
    } else if (op === 'archive' || op === 'trash') {
      await mailRpc('messages.move', { messageIds: ids, targetRole: op })
    }
    setCheckedThreadIds(new Set())
    void loadThreads()
    void loadBootstrap(true)
    showToast(`已批量处理 ${ids.length} 封邮件`)
  }

  async function handleReply(mode, message) {
    if (!message) return
    try {
      const res = await mailRpc('draft.save', {
        draft: {
          accountId: message.accountId,
          mode,
          replyToMessageId: message.id,
          threadId: message.threadId,
          bodyMarkdown:
            mode === 'forward'
              ? `\n\n---\n**转发自** ${formatAddrShort(message.from)}：\n\n${message.cleanMarkdown || message.plainText || ''}`
              : '',
          origin: 'user',
        },
      })
      setActiveDraft(res.draft)
    } catch (err) {
      showToast(err?.message || '创建回复草稿失败')
    }
  }

  function handleAskAi(message, intent = 'chat') {
    setChatMode('thread')
    chatWinRef.current?.open()
    if (intent === 'summarize') {
      void chatWinRef.current?.sendPrompt(
        `请帮我总结「${message.subject}」这串邮件的核心事实、需要采取的行动和截止时间（DDL）。`,
        { tabId: 'thread' },
      )
    } else if (intent === 'draft_reply') {
      void chatWinRef.current?.sendPrompt(
        `请基于「${message.subject}」的上下文，调用 \`siling_mail\` 的 \`create_draft\`（mode="reply", replyToMessageId="${message.id}"）为我起草一封清晰礼貌的回复草稿，供我审阅后手动发送。`,
        { tabId: 'thread' },
      )
    }
  }

  function handlePinExcerpt(ex) {
    if (!ex?.text) return
    setExcerpts((prev) => [...prev.slice(-23), { ...ex, id: crypto.randomUUID().slice(0, 8), label: ex.subject || ex.from || '邮件片段' }])
    chatWinRef.current?.open()
    showToast('已固定邮件片段到 AI 对话上下文')
  }

  async function handleApplyTriage(proposalId) {
    try {
      const res = await mailRpc('triage.apply', { proposalId, humanConfirmed: true })
      showToast(`已执行整理提案（处理 ${res.applied} 封邮件）`)
      await loadBootstrap(true)
      await loadThreads()
    } catch (err) {
      showToast(err?.message || '应用整理提案失败')
    }
  }

  async function handleDismissTriage(proposalId) {
    await mailRpc('triage.dismiss', { proposalId }).catch(() => {})
    await loadBootstrap(true)
  }

  const accounts = bootstrap?.accounts || []
  const counts = bootstrap?.counts || {}
  const drafts = bootstrap?.drafts || []
  const pendingTriage = bootstrap?.pendingTriage || []
  const isDraftsView = nav.folderRole === 'drafts' && !nav.folderId

  const mailChatTabs = useMemo(
    () => [
      {
        id: 'thread',
        label: '当前邮件',
        disabled: !activeThread,
        title: activeThread ? `当前邮件：${activeThread.subject}` : '请先打开一封邮件',
        nativeSessionId: activeThreadSessionId,
        workspaceOrigin: {
          workspace: 'mail',
          module: 'mail-thread',
          label: '邮件 · 线程',
          entityId: activeThread?.threadId || '',
          entityTitle: activeThread?.subject || '',
        },
        quickActions: MAIL_THREAD_QUICK_ACTIONS,
        contextStrip: (
          <div className="acw-ctx-row" title={activeThread?.subject || '选择一封邮件即可围绕当前对话线程追问'}>
            <span className="acw-ctx-tag">当前邮件</span>
            <span className={'acw-ctx-text' + (activeThread ? ' is-strong' : '')}>
              {activeThread?.subject || '选择一封邮件即可围绕当前对话线程追问'}
            </span>
            {activeThread && (
              <span className="acw-ctx-meta">{activeThread.messages?.length || 1} 封</span>
            )}
          </div>
        ),
      },
      {
        id: 'global',
        label: '全邮箱助手',
        nativeSessionId: globalSessionId,
        workspaceOrigin: {
          workspace: 'mail',
          module: 'mail-global',
          label: '邮件',
        },
        quickActions: MAIL_GLOBAL_QUICK_ACTIONS,
        contextStrip: (
          <div className="acw-ctx-row">
            <span className="acw-ctx-tag">全邮箱</span>
            <span
              className="acw-ctx-text"
              title="跨所有已接入邮箱检索 · 总结 · 批量整理提案 · 起草回复"
            >
              跨所有已接入邮箱检索 · 总结 · 批量整理提案 · 起草回复
            </span>
          </div>
        ),
      },
    ],
    [activeThread, activeThreadSessionId, globalSessionId],
  )

  return (
    <div
      ref={hostRef}
      className={'mail-root' + (resizing ? ' is-resizing' : '')}
      data-mail-workspace
      data-acw-docked={chatLayout.docked ? 'true' : undefined}
      style={chatLayout.docked ? { '--acw-dock-width': `${chatLayout.dockWidth}px` } : undefined}
    >
      {/* ── Fixed 44px Top Bar ── */}
      <header className="mail-topbar">
        <div className="mail-topbar-left">
          <WorkspaceSwitcher
            active="mail"
            onOrdinary={onOrdinary}
            onLibrary={onLibrary}
            onAgents={onAgents}
            onMail={() => {}}
            onPersonal={onPersonal}
            mailUnread={counts.inboxUnread || 0}
            compact
          />
        </div>

        <form
          className="mail-topbar-center"
          onSubmit={(e) => {
            e.preventDefault()
            setQuery(searchInput.trim())
          }}
        >
          <label className="mail-search-box">
            <span aria-hidden="true">⌕</span>
            <input
              ref={searchRef}
              type="search"
              aria-label="跨多邮箱全文搜索"
              placeholder="跨邮箱搜索主题、发件人、正文、附件（支持 from: is:unread has:attachment）"
              value={searchInput}
              onChange={(e) => {
                setSearchInput(e.target.value)
                if (!e.target.value.trim() && query) setQuery('')
              }}
            />
            {searchInput ? (
              <button
                type="button"
                className="mail-search-clear"
                aria-label="清空搜索"
                onClick={() => {
                  setSearchInput('')
                  setQuery('')
                }}
              >
                ✕
              </button>
            ) : (
              <kbd aria-hidden="true">/</kbd>
            )}
          </label>
        </form>

        <div className="mail-topbar-right">
          <button
            type="button"
            className="mail-btn mail-btn-secondary"
            disabled={syncingAll || !accounts.length}
            onClick={handleSyncAll}
            title="立即同步全部已启用邮箱"
          >
            {syncingAll ? '同步中…' : '↻ 收信同步'}
          </button>
          <button
            type="button"
            className="mail-btn mail-btn-primary"
            disabled={!accounts.length}
            onClick={() =>
              setActiveDraft({
                accountId: nav.accountId || accounts[0]?.id || '',
                mode: 'new',
                to: [],
                cc: [],
                bcc: [],
                subject: '',
                bodyMarkdown: '',
              })
            }
          >
            ＋ 写邮件
          </button>
          <button
            type="button"
            className={'mail-btn ' + (chatLayout.open ? 'mail-btn-secondary' : 'mail-btn-ghost')}
            aria-pressed={chatLayout.open}
            onClick={toggleChat}
            title="展开或收起邮件 Agent Chat 悬浮/吸附窗口"
          >
            ✦ AI 助手
          </button>
          <WorkspaceSettingsButton workspace="mail" className="uaw-ghost-icon" />
        </div>
      </header>

      {bootError && (
        <div className="mail-banner mail-banner-err" style={{ margin: '8px 12px 0' }} role="alert">
          {bootError}
        </div>
      )}

      {/* ── Main 4-Pane Body ── */}
      <div className="mail-body">
        {/* Pane 1: Account & Folder Sidebar */}
        <nav className="mail-sidebar" style={{ width: sidebarW }} aria-label="邮箱与文件夹导航">
          <div className="mail-sidebar-scroll">
            <div className="mail-nav-group">
              <div className="mail-nav-section-head">
                <span>统一收件箱</span>
              </div>
              {UNIFIED_NAV.map((item) => {
                const active = !nav.accountId && !nav.folderId && nav.folderRole === item.role
                const num = Number(counts[item.badgeKey] || 0)
                return (
                  <button
                    key={item.role}
                    type="button"
                    className={'mail-nav-item' + (active ? ' is-active' : '')}
                    onClick={() => {
                      setNav({ accountId: '', folderId: '', folderRole: item.role, label: item.label })
                      setCheckedThreadIds(new Set())
                    }}
                  >
                    <span className="mail-nav-icon" aria-hidden="true">
                      {item.icon}
                    </span>
                    <span className="mail-nav-label">{item.label}</span>
                    {num > 0 && <span className={'mail-nav-badge' + (item.muted ? ' is-muted' : '')}>{num}</span>}
                  </button>
                )
              })}
            </div>

            <div className="mail-nav-group">
              <div className="mail-nav-section-head">
                <span>已接入邮箱 ({accounts.length})</span>
                <button
                  type="button"
                  className="mail-link-btn"
                  onClick={() => setAccountModal({ open: true, account: null, presetId: 'gmail' })}
                >
                  ＋ 添加
                </button>
              </div>

              {accounts.map((acc) => {
                const isOpen = expandedAccounts[acc.id] !== false
                const ka = acc.keepAlive || {}
                const isManualReconnecting = reconnectingIds.has(acc.id)
                const isBusy = acc.syncing || isManualReconnecting || ka.state === 'connecting'
                const isReconnecting = !isBusy && (ka.state === 'reconnecting' || acc.lastSyncStatus === 'reconnecting')
                const isAuthError = ka.state === 'auth_error'
                const isError =
                  !isBusy &&
                  !isReconnecting &&
                  (isAuthError || ka.state === 'degraded' || acc.lastSyncStatus === 'error')
                const isOk = !isBusy && !isReconnecting && !isError && (ka.state === 'connected' || acc.lastSyncStatus === 'ok')
                const statusClass = isBusy
                  ? 'is-syncing'
                  : isReconnecting
                    ? 'is-reconnecting'
                    : isError
                      ? 'is-error'
                      : isOk
                        ? 'is-ok'
                        : 'is-idle'
                const statusTooltip = formatAccountStatusTooltip(acc)
                const retryWaitSec =
                  ka.nextRetryAt && ka.nextRetryAt > Date.now()
                    ? Math.max(1, Math.ceil((ka.nextRetryAt - Date.now()) / 1000))
                    : 0
                const errorText = acc.lastError || ka.lastError || ''
                return (
                  <div key={acc.id} className="mail-acc-block">
                    <div className="mail-acc-head">
                      <button
                        type="button"
                        className="mail-acc-toggle"
                        onClick={() =>
                          setExpandedAccounts((prev) => ({ ...prev, [acc.id]: !isOpen }))
                        }
                        title={`${acc.name} <${acc.email}>\n${statusTooltip}`}
                      >
                        <span aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                        <span className="mail-acc-dot" style={{ background: acc.color || '#2563eb' }} />
                        <span className="mail-acc-title">{acc.name}</span>
                        <span className={`mail-acc-status ${statusClass}`} title={statusTooltip} />
                        {acc.unreadCount > 0 && <span className="mail-nav-badge">{acc.unreadCount}</span>}
                      </button>
                      <button
                        type="button"
                        className="uaw-ghost-icon is-sm"
                        aria-label={`编辑 ${acc.name}`}
                        title="账号设置"
                        onClick={() => setAccountModal({ open: true, account: acc, presetId: acc.presetId })}
                      >
                        ⚙
                      </button>
                    </div>

                    {isReconnecting && (
                      <div className="mail-acc-reconnecting" role="status">
                        <span className="mail-acc-notice-text">
                          自动重连保活中{retryWaitSec > 0 ? ` · ${retryWaitSec}s 后重试` : '…'}
                        </span>
                        <button
                          type="button"
                          className="mail-acc-inline-btn"
                          disabled={isManualReconnecting}
                          onClick={() => handleReconnectAccount(acc.id)}
                        >
                          立即重连
                        </button>
                      </div>
                    )}

                    {isError && errorText && (
                      <div className="mail-acc-err" role="alert">
                        <div className="mail-acc-err-body">
                          <span>{errorText}</span>
                          {ka.autoRecoveryActive && (
                            <span className="mail-acc-err-sub">
                              自动保活已开启{retryWaitSec > 0 ? ` · ${retryWaitSec}s 后自动重试` : ' · 持续自动重试中'}
                            </span>
                          )}
                        </div>
                        {isAuthError ? (
                          <button
                            type="button"
                            className="mail-acc-inline-btn"
                            onClick={() => setAccountModal({ open: true, account: acc, presetId: acc.presetId })}
                          >
                            检查设置
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="mail-acc-inline-btn"
                            disabled={isManualReconnecting}
                            onClick={() => handleReconnectAccount(acc.id)}
                          >
                            {isManualReconnecting ? '重连中…' : '立即重连'}
                          </button>
                        )}
                      </div>
                    )}

                    {isOpen && (
                      <div className="mail-acc-folders">
                        {(acc.folders || []).map((f) => {
                          const fActive = nav.accountId === acc.id && nav.folderId === f.id
                          return (
                            <button
                              key={f.id}
                              type="button"
                              className={'mail-nav-item' + (fActive ? ' is-active' : '')}
                              onClick={() => {
                                setNav({
                                  accountId: acc.id,
                                  folderId: f.id,
                                  folderRole: f.role,
                                  label: `${acc.name} · ${f.name}`,
                                })
                                setCheckedThreadIds(new Set())
                              }}
                            >
                              <span className="mail-nav-icon" aria-hidden="true">
                                {ROLE_ICONS[f.role] || '▸'}
                              </span>
                              <span className="mail-nav-label">{f.name}</span>
                              {f.unreadCount > 0 ? (
                                <span className="mail-nav-badge">{f.unreadCount}</span>
                              ) : f.totalCount > 0 ? (
                                <span className="mail-nav-badge is-muted">{f.totalCount}</span>
                              ) : null}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>

          <div className="mail-sidebar-foot">
            <button
              type="button"
              className="mail-btn mail-btn-secondary mail-btn-block"
              onClick={() => setAccountModal({ open: true, account: null, presetId: 'gmail' })}
            >
              ＋ 添加邮箱账号
            </button>
          </div>
        </nav>

        <div className="mail-resize-handle" onPointerDown={(e) => startResize('sidebar', e.clientX)} />

        {/* Pane 2: Thread / Drafts List */}
        <section className="mail-list-pane" style={{ width: listW }} aria-label="邮件列表">
          <div className="mail-list-header">
            <div className="mail-list-title-row">
              <h2>{query ? `搜索：${query}` : nav.label}</h2>
              <span className="mail-list-count">
                {isDraftsView ? `${drafts.length} 份草稿` : `${threadPage.total || 0} 串对话`}
              </span>
            </div>
            {!isDraftsView && (
              <div className="mail-filter-pills" role="group" aria-label="列表筛选">
                {[
                  ['all', '全部'],
                  ['unread', '未读'],
                  ['starred', '星标'],
                  ['attachments', '含附件'],
                ].map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    className={'mail-pill-btn' + (quickFilter === k ? ' is-active' : '')}
                    onClick={() => setQuickFilter(k)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            )}
          </div>

          {checkedThreadIds.size > 0 && (
            <div className="mail-batch-bar">
              <span>已选 {checkedThreadIds.size}</span>
              <button type="button" className="mail-mini-btn" onClick={() => handleBatchAction('read')}>
                已读
              </button>
              <button type="button" className="mail-mini-btn" onClick={() => handleBatchAction('unread')}>
                未读
              </button>
              <button type="button" className="mail-mini-btn" onClick={() => handleBatchAction('star')}>
                星标
              </button>
              <button type="button" className="mail-mini-btn" onClick={() => handleBatchAction('archive')}>
                归档
              </button>
              <button type="button" className="mail-mini-btn" onClick={() => handleBatchAction('trash')}>
                删除
              </button>
              <button type="button" className="mail-link-btn" onClick={() => setCheckedThreadIds(new Set())}>
                取消
              </button>
            </div>
          )}

          <div className="mail-list-scroll">
            {isDraftsView ? (
              drafts.length === 0 ? (
                <div className="mail-list-empty">暂无草稿。点击「写邮件」或让右侧 AI 帮你起草回复。</div>
              ) : (
                drafts.map((d) => (
                  <div
                    key={d.id}
                    className={'mail-thread-item' + (activeDraft?.id === d.id ? ' is-selected' : '')}
                    onClick={() => setActiveDraft(d)}
                  >
                    <div className="mail-ti-body">
                      <div className="mail-ti-row1">
                        <span className="mail-ti-sender">
                          {d.origin === 'agent' ? '✦ AI 草稿 · ' : '草稿 · '}
                          {d.to?.map(formatAddrShort).join(', ') || '(未填收件人)'}
                        </span>
                        <span className="mail-ti-time">{formatMailDate(d.updatedAt)}</span>
                      </div>
                      <div className="mail-ti-subject">{d.subject || '(无主题)'}</div>
                      <div className="mail-ti-snippet">{d.bodyMarkdown.slice(0, 120) || '(空正文)'}</div>
                    </div>
                  </div>
                ))
              )
            ) : loadingList && !threadPage.items.length ? (
              <div className="mail-list-empty">
                <span className="mail-spinner" /> 正在加载邮件…
              </div>
            ) : threadPage.items.length === 0 ? (
              <div className="mail-list-empty">
                {accounts.length === 0
                  ? '尚未接入邮箱账号，点击右侧或左下角添加谷歌邮箱 / 学校邮箱 / QQ 邮箱。'
                  : query
                    ? '没有找到匹配的邮件，试试更换关键词或清除筛选。'
                    : '当前文件夹为空。'}
              </div>
            ) : (
              threadPage.items.map((item) => {
                const selected = !activeDraft && selectedThreadId === item.threadId
                const checked = checkedThreadIds.has(item.threadId)
                return (
                  <div
                    key={item.threadId}
                    className={
                      'mail-thread-item' +
                      (selected ? ' is-selected' : '') +
                      (item.isUnread ? ' is-unread' : '')
                    }
                    onClick={() => openThread(item.threadId)}
                  >
                    <input
                      type="checkbox"
                      className="mail-ti-check"
                      aria-label={`选择 ${item.subject}`}
                      checked={checked}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => {
                        setCheckedThreadIds((prev) => {
                          const next = new Set(prev)
                          if (e.target.checked) next.add(item.threadId)
                          else next.delete(item.threadId)
                          return next
                        })
                      }}
                    />
                    <div className="mail-ti-body">
                      <div className="mail-ti-row1">
                        {item.isUnread && <span className="mail-ti-unread-dot" aria-label="未读" />}
                        <span
                          className="mail-ti-acc-dot"
                          style={{ background: item.accountColor || '#2563eb' }}
                          title={`${item.accountName} <${item.accountEmail}>`}
                        />
                        <span className="mail-ti-sender">{formatAddrShort(item.from)}</span>
                        {item.messageCount > 1 && <span className="mail-ti-count">{item.messageCount}</span>}
                        <span className="mail-ti-time">{formatMailDate(item.latestAt)}</span>
                      </div>
                      <div className="mail-ti-row2">
                        <span className="mail-ti-subject">{item.subject}</span>
                        {item.hasAttachments && (
                          <span title="含附件" aria-label="含附件">
                            📎
                          </span>
                        )}
                        <button
                          type="button"
                          className={'mail-ti-star' + (item.isStarred ? ' is-starred' : '')}
                          aria-label={item.isStarred ? '取消星标' : '加星标'}
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleToggleStar(item)
                          }}
                        >
                          {item.isStarred ? '★' : '☆'}
                        </button>
                      </div>
                      <div className="mail-ti-snippet">{item.snippet}</div>
                      {item.labels?.length > 0 && (
                        <div className="mail-ti-labels">
                          {item.labels.map((lb) => (
                            <span key={lb} className="mail-label-tag">
                              {lb}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </section>

        <div className="mail-resize-handle" onPointerDown={(e) => startResize('list', e.clientX)} />

        {/* Pane 3: Main Reader / Composer / Onboarding Stage */}
        <main className="mail-stage" aria-label="邮件正文与撰写区">
          {/* Pending AI Triage Proposals */}
          {pendingTriage.map((prop) => (
            <div key={prop.id} className="mail-triage-card" role="region" aria-label="AI 邮件整理提案">
              <div className="mail-triage-head">
                <strong>✦ AI 批量整理提案：{prop.summary}</strong>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="mail-btn mail-btn-primary"
                    onClick={() => handleApplyTriage(prop.id)}
                  >
                    确认执行 ({prop.actions.length})
                  </button>
                  <button
                    type="button"
                    className="mail-btn mail-btn-ghost"
                    onClick={() => handleDismissTriage(prop.id)}
                  >
                    忽略
                  </button>
                </div>
              </div>
              <div className="mail-triage-list">
                {prop.actions.map((a, idx) => (
                  <div key={idx} className="mail-triage-row">
                    <span className="mail-triage-op">
                      {TRIAGE_OP_LABELS[a.action] || a.action}
                      {a.label ? ` · ${a.label}` : ''}
                    </span>
                    <span style={{ fontWeight: 500 }}>{a.subject}</span>
                    {a.reason && <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>— {a.reason}</span>}
                  </div>
                ))}
              </div>
            </div>
          ))}

          {activeDraft ? (
            <MailComposer
              draft={activeDraft}
              accounts={accounts}
              onClose={() => setActiveDraft(null)}
              onSaved={(d) => {
                setActiveDraft(d)
                void loadBootstrap(true)
              }}
              onSent={() => {
                showToast('✓ 邮件已发送')
                void loadBootstrap(true)
                void loadThreads()
              }}
              onDeleted={() => {
                showToast('已丢弃草稿')
                void loadBootstrap(true)
              }}
            />
          ) : !loadingBoot && accounts.length === 0 ? (
            <div className="mail-onboarding">
              <div className="mail-onboarding-card">
                <h1>统一多邮箱 + Agent Chat Native 工作台</h1>
                <p>
                  像 Foxmail 一样把谷歌邮箱、学校邮箱和 QQ 邮箱聚合到本机统一管理，同时在右侧直接用原生 Agent 对话检索、总结、提炼 DDL、起草回复或归档到 Library 笔记库。
                </p>
                <div className="mail-onboarding-grid">
                  <button
                    type="button"
                    className="mail-onboard-btn"
                    onClick={() => setAccountModal({ open: true, account: null, presetId: 'gmail' })}
                  >
                    <span className="mail-preset-dot" style={{ background: '#ea4335' }} />
                    <strong>接入谷歌邮箱</strong>
                    <span>应用密码 / OAuth2 / 代理</span>
                  </button>
                  <button
                    type="button"
                    className="mail-onboard-btn"
                    onClick={() => setAccountModal({ open: true, account: null, presetId: 'university-imap' })}
                  >
                    <span className="mail-preset-dot" style={{ background: '#2563eb' }} />
                    <strong>接入学校邮箱</strong>
                    <span>Coremail / O365 / 企业邮</span>
                  </button>
                  <button
                    type="button"
                    className="mail-onboard-btn"
                    onClick={() => setAccountModal({ open: true, account: null, presetId: 'qq' })}
                  >
                    <span className="mail-preset-dot" style={{ background: '#f59e0b' }} />
                    <strong>接入 QQ 邮箱</strong>
                    <span>IMAP/SMTP 16 位授权码</span>
                  </button>
                </div>
                <ul className="mail-onboarding-features">
                  <li><strong>本地优先 & 隐私安全</strong>：密钥托管于 macOS Keychain，HTML 邮件强沙箱渲染并默认拦截远程追踪像素。</li>
                  <li><strong>Agent 安全边界</strong>：AI 可跨邮箱检索、总结、起草回复草稿和提交整理提案，绝不绕过人工直接发信或永久删信。</li>
                  <li><strong>研究工作流联动</strong>：重要往来邮件可一键归档到「普通笔记 / 具身学习日志」，保留统一 YAML 检索元信息。</li>
                </ul>
              </div>
            </div>
          ) : (
            <MailThreadReader
              thread={activeThread}
              loading={loadingThread}
              allowRemoteImages={allowRemoteImages}
              onAllowRemoteImages={() => {
                if (activeThread) void openThread(activeThread.threadId, { allowImages: true, markRead: false })
              }}
              onToggleStar={handleToggleStar}
              onToggleRead={handleToggleRead}
              onArchive={(t) => handleMoveThread(t, 'archive')}
              onTrash={(t) => handleMoveThread(t, 'trash')}
              onReply={handleReply}
              onExportNote={() => setExportModalOpen(true)}
              onAskAi={handleAskAi}
              onPinExcerpt={handlePinExcerpt}
            />
          )}
        </main>
      </div>

      {/* Unified Reusable Agent Chat Window Plugin (floating / snap-to-dock / minimize / shared config) */}
      <AgentChatWindow
        ref={chatWinRef}
        hostRef={hostRef}
        workspaceId="mail"
        titleLabel="邮件助手"
        cwd={bootstrap?.libraryRoot || ''}
        defaultOpen={false}
        defaultMode="floating"
        tabs={mailChatTabs}
        activeTabId={chatMode}
        onTabChange={setChatMode}
        excerpts={excerpts}
        onRemoveExcerpt={(id) => setExcerpts((prev) => prev.filter((x) => x.id !== id))}
        onClearExcerpts={() => setExcerpts([])}
        workspaceContext={{
          workspace: 'mail',
          module: chatMode === 'thread' ? 'mail-thread' : 'mail-global',
          entityId: activeThread?.threadId || '',
          entityTitle: activeThread?.subject || '',
        }}
        onBeforeSend={async (activeSession) => {
          await syncMailChatContext(activeSession?.nativeSessionId || '')
        }}
        onNewSession={async ({ tabId, providerId }) => {
          if (providerId === 'dsh') {
            if (tabId === 'thread' && activeThread?.threadId) {
              const clean = activeThread.threadId.replace(/[^a-z0-9]/gi, '').slice(0, 16) || 't'
              const nextId = `siling-mail-thread-${clean}-${crypto.randomUUID()}`
              setThreadSessions((prev) => ({ ...prev, [activeThread.threadId]: nextId }))
              const created = await uawRpc('sessions.create', {
                providerId: 'dsh',
                targetId: 'local',
                sessionId: nextId,
                cwd: bootstrap?.libraryRoot || '',
                workspaceOrigin: {
                  workspace: 'mail',
                  module: 'mail-thread',
                  label: '邮件 · 线程',
                  entityId: activeThread.threadId,
                  entityTitle: activeThread.subject || '',
                },
              })
              return { sessionKey: created.sessionKey }
            }
            const nextGlobal = `siling-mail-global-${crypto.randomUUID()}`
            setGlobalSessionId(nextGlobal)
            const created = await uawRpc('sessions.create', {
              providerId: 'dsh',
              targetId: 'local',
              sessionId: nextGlobal,
              cwd: bootstrap?.libraryRoot || '',
              workspaceOrigin: { workspace: 'mail', module: 'mail-global', label: '邮件' },
            })
            return { sessionKey: created.sessionKey }
          }
          return null
        }}
        onOpenInAgentBase={(sessionKey) => onOpenInAgentBase?.(sessionKey)}
        onOpenSettings={() =>
          onOpenSettings ? onOpenSettings() : openWorkspaceSettings({ workspace: 'mail', tab: 'runtimes' })
        }
        onLayoutChange={setChatLayout}
      />

      {/* Modals */}
      {accountModal.open && (
        <AccountModal
          key={`${accountModal.account?.id || 'new'}:${accountModal.presetId || 'default'}`}
          open={accountModal.open}
          initialAccount={accountModal.account}
          initialPresetId={accountModal.presetId}
          presets={bootstrap?.presets || []}
          credentialBackend={bootstrap?.credentialBackend || 'keychain'}
          onClose={() => setAccountModal({ open: false, account: null, presetId: '' })}
          onSaved={async (acc, { triggerSync }) => {
            await loadBootstrap(true)
            showToast(`已保存邮箱「${acc.name}」`)
            if (triggerSync && acc.enabled && acc.imap?.host) {
              void mailRpc('sync.account', { accountId: acc.id }).catch((err) => {
                showToast(`同步失败：${err?.message || err}`)
              })
            }
          }}
          onDeleted={async () => {
            setNav({ accountId: '', folderId: '', folderRole: 'inbox', label: '全部收件箱' })
            setActiveThread(null)
            await loadBootstrap(true)
            await loadThreads()
            showToast('已移除邮箱账号')
          }}
        />
      )}

      <ExportNoteModal
        open={exportModalOpen}
        thread={activeThread}
        onClose={() => setExportModalOpen(false)}
        onExported={(res) => showToast(`✓ 已归档到 ${res.relativePath}`)}
      />

      {toast && (
        <div className="mail-toast" role="status">
          {toast}
        </div>
      )}
    </div>
  )
}
