/**
 * QuickChatView — Lightweight standalone floating AI Q&A window (`?view=quick-chat`).
 *
 * Designed for the macOS floating dock (`Siling.app` → `QuickChatPanel`):
 * - Entry A (Dock button): opens cleanly without attaching context.
 * - Entry C (Global shortcut ⌥S): opens with the current text selection attached as a
 *   removable context chip + two lightweight quick actions (`解释这段`, `翻译`).
 * - Defaults to DSH built-in runtime (`dsh`), with compact runtime/model switching.
 * - Persists conversations into `Agent 工作台` under a dedicated collapsible `随心聊` group
 *   (`workspaceOrigin: { workspace: 'quick-chat', module: 'quick-chat', label: '随心聊' }`).
 * - Reuses the latest `quick-chat` session by default, with 1-click `+ 新对话`,
 *   `↗ 在 Agent 工作台继续`, copy Markdown, and `丢进随手剪藏`.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { extractClipContent } from '../capture/clip-markdown.mjs'
import { Markdown } from './markdown.jsx'
import {
  appendOptimisticTurn,
  applyLiveEventToSession,
  createOptimisticTurn,
  getCachedBootstrap,
  getCachedSessionDetail,
  mergeOptimisticTurnsIntoSession,
  mergeSessionSnapshotSafely,
  prefetchUawBootstrap,
  removeOptimisticTurn,
  subscribeUawStream,
  uawRpc,
} from '../agents/uaw-api.mjs'
import { UawComposer } from '../agents/uaw-composer.jsx'
import { UawFileDropOverlay, useFileDropZone } from '../agents/uaw-file-drop-zone.jsx'
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ExternalLinkIcon,
  PlusIcon,
  RuntimeMark,
  SparklesIcon,
} from '../agents/uaw-icons.jsx'
import { UawTimeline } from '../agents/uaw-timeline.jsx'
import { readSharedDetailMode, subscribeSharedDetailMode } from '../../agent-chat-window/contract.mjs'

const QUICK_CHAT_ORIGIN = Object.freeze({
  workspace: 'quick-chat',
  module: 'quick-chat',
  label: '随心聊',
})

const SELECTION_QUICK_ACTIONS = Object.freeze([
  {
    id: 'explain',
    label: '解释这段',
    prompt: '请用清晰简洁的中文解释上面这段内容的核心含义与关键点。',
  },
  {
    id: 'translate',
    label: '翻译',
    prompt: '请将上面这段内容准确自然地翻译成中文（若原文已是中文则译为地道英文），保留关键专业术语。',
  },
])

const SCREENSHOT_QUICK_ACTIONS = Object.freeze([
  {
    id: 'explain-image',
    label: '解释这张图',
    prompt: '请结合附带截图，先说核心结论，再用清晰的中文解释图中的结构、关键信息或报错原因。',
  },
  {
    id: 'extract-formula',
    label: '提取公式 / LaTeX',
    prompt: '请准确识别截图中的数学公式或推导步骤，以标准 LaTeX 格式输出，并简要说明关键符号含义。',
  },
  {
    id: 'extract-table',
    label: '提取表格 / 文字',
    prompt: '请准确提取截图中的表格数据或文字内容，以规范的 Markdown 表格或要点整理输出。',
  },
  {
    id: 'clip-image',
    label: '存入随手剪藏',
    kind: 'clip-image',
  },
])

const WEBPAGE_QUICK_ACTIONS = Object.freeze([
  {
    id: 'summarize-page',
    label: '总结本页要点',
    prompt: '请先给出一句话核心结论，再用结构化要点总结上面这篇网页内容的关键信息与值得关注的细节。',
  },
  {
    id: 'explain-page',
    label: '深度解读',
    prompt: '请结合上面的网页内容，解释其核心思路、关键机制与潜在局限，并指出值得进一步查证的问题。',
  },
  {
    id: 'clip-page',
    label: '收入随手剪藏',
    kind: 'clip-page',
  },
])

function makeQuickChatNativeId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `siling-quick-chat-${crypto.randomUUID()}`
    }
  } catch {}
  return `siling-quick-chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function postNativeQuickChat(payload) {
  try {
    const handler = window.webkit?.messageHandlers?.quickChat
    if (handler && typeof handler.postMessage === 'function') {
      handler.postMessage(payload)
      return true
    }
  } catch {}
  return false
}

function formatQuotedSelectionPrompt(selectionCtx, instruction) {
  const cleanSel = String(selectionCtx?.text || '').trim()
  const cleanAsk = String(instruction || '').trim()
  if (!cleanSel) return cleanAsk
  const headerParts = []
  if (selectionCtx?.contextKind === 'webpage') {
    if (selectionCtx.windowTitle) headerParts.push(`来源网页：${selectionCtx.windowTitle}`)
    if (selectionCtx.pageUrl) headerParts.push(`链接：${selectionCtx.pageUrl}`)
  }
  const header = headerParts.length ? `${headerParts.join('\n')}\n\n` : ''
  const quoted = cleanSel
    .split(/\r?\n/)
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n')
  return cleanAsk ? `${header}${quoted}\n\n${cleanAsk}` : `${header}${quoted}`
}

async function uploadQuickChatDataUrl({ dataBase64, name, mimeType }) {
  const res = await fetch('api/uaw.upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: name || 'screenshot.png',
      mimeType: mimeType || 'image/png',
      dataBase64,
    }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `截图上传失败 (HTTP ${res.status})`)
  return data
}

function stripDataUrlPrefix(dataUrl) {
  const raw = String(dataUrl || '')
  const comma = raw.indexOf(',')
  return comma >= 0 ? raw.slice(comma + 1) : raw
}

const MAX_SELECTION_CHARS = 120_000

function extractQuickChatSelection(detail) {
  if (!detail || typeof detail !== 'object') return null
  const html = typeof detail.html === 'string' ? detail.html.slice(0, MAX_SELECTION_CHARS * 4) : ''
  const text = typeof detail.text === 'string' ? detail.text.slice(0, MAX_SELECTION_CHARS) : ''
  if (!html.trim() && !text.trim()) return null
  const appName = String(detail.sourceApp || detail.appName || '').trim()
  const bundleId = String(detail.bundleId || '').trim()
  const windowTitle = String(detail.windowTitle || '').trim()
  const pageUrl = String(detail.pageUrl || detail.url || '').trim()
  const contextKind = String(detail.contextKind || (pageUrl ? 'webpage' : 'selection')).trim()
  const extracted = extractClipContent({
    html,
    text,
    appName,
    bundleId,
    windowTitle,
    url: pageUrl,
  })
  const markdown = String(extracted.markdown || '').trim().slice(0, MAX_SELECTION_CHARS)
  if (!markdown) return null
  return {
    text: markdown,
    plainText: String(extracted.plainText || markdown).trim(),
    strategy: extracted.strategy || 'text',
    features: Array.isArray(extracted.features) ? extracted.features : [],
    sourceApp: appName,
    windowTitle,
    pageUrl,
    contextKind,
  }
}

function clipPreviewLine(text, maxChars = 72) {
  const oneLine = String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (oneLine.length <= maxChars) return oneLine
  return oneLine.slice(0, maxChars - 1) + '…'
}

export function QuickChatView() {
  const cached = getCachedBootstrap()
  const [providers, setProviders] = useState(() => cached?.providers || [])
  const [defaultCwd, setDefaultCwd] = useState(() => cached?.defaultCwd || '')
  const [pendingRequests, setPendingRequests] = useState(() => cached?.pendingRequests || [])
  const [providerId, setProviderId] = useState('dsh')
  const [sessionKey, setSessionKey] = useState('')
  const [session, setSession] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [draft, setDraft] = useState('')
  const [config, setConfig] = useState(null)
  const [configProviderId, setConfigProviderId] = useState('')
  const [selectedModel, setSelectedModel] = useState('')
  const [selectedEffort, setSelectedEffort] = useState('')
  const [selectedMode, setSelectedMode] = useState('')
  const [selectedSandbox, setSelectedSandbox] = useState('')
  const [detailMode, setDetailMode] = useState(() => readSharedDetailMode())

  // Selection / webpage context (populated via ⌥S or Chrome Web Companion)
  const [selectionCtx, setSelectionCtx] = useState(null) // { text, sourceApp, windowTitle, pageUrl, contextKind } | null
  const [selectionExpanded, setSelectionExpanded] = useState(false)
  // Screenshot / image context (populated via F1 screenshot, pinned image, or clipboard history image)
  const [imageCtx, setImageCtx] = useState(null) // { dataUrl, name, mimeType, sourceApp, windowTitle, attachment, uploading, error } | null
  const imageUploadRef = useRef(null)

  const inputRef = useRef(null)
  const composerRef = useRef(null)
  const sessionRef = useRef(session)
  sessionRef.current = session
  const activeKeyRef = useRef(sessionKey)
  activeKeyRef.current = sessionKey || sessionRef.current?.sessionKey || ''
  const loadSeqRef = useRef(0)
  const loadAbortRef = useRef(null)
  const creatingSessionRef = useRef(null)
  const configPatchSeqRef = useRef(0)
  const configPatchQueueRef = useRef(Promise.resolve())
  const noticeTimerRef = useRef(null)
  const isNativeWebView = Boolean(
    typeof window !== 'undefined' && window.webkit?.messageHandlers?.quickChat,
  )

  const showNotice = useCallback((msg, duration = 2200) => {
    setNotice(msg)
    clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setNotice(''), duration)
  }, [])

  useEffect(() => () => clearTimeout(noticeTimerRef.current), [])
  useEffect(() => subscribeSharedDetailMode(setDetailMode), [])

  const focusInput = useCallback(() => {
    requestAnimationFrame(() => {
      inputRef.current?.focus?.()
    })
  }, [])

  const runnableProviders = useMemo(() => {
    const filtered = (Array.isArray(providers) ? providers : []).filter(
      (p) => p && !p.capabilities?.readOnly && p.id !== 'chatgpt-web',
    )
    // Keep DSH built-in first so Quick Chat's default runtime is immediately obvious
    const sorted = [...filtered].sort((a, b) => {
      if (a.id === 'dsh') return -1
      if (b.id === 'dsh') return 1
      return 0
    })
    return sorted.length ? sorted : [{ id: 'dsh', shortName: 'DSH', name: 'DSH 内置' }]
  }, [providers])

  const effectiveProviderId = session?.providerId || providerId || 'dsh'
  const providerMeta = useMemo(
    () =>
      providers.find((p) => p.id === effectiveProviderId) ||
      runnableProviders[0] ||
      { id: 'dsh', shortName: 'DSH', name: 'DSH 内置' },
    [providers, runnableProviders, effectiveProviderId],
  )

  const sessionPendingRequests = useMemo(() => {
    const key = session?.sessionKey || sessionKey
    if (!key) return []
    return (Array.isArray(pendingRequests) ? pendingRequests : []).filter((r) => r.sessionKey === key)
  }, [pendingRequests, session?.sessionKey, sessionKey])

  const hasOnlyNextTurnInput =
    sessionPendingRequests.length > 0 &&
    sessionPendingRequests.every((r) => r.nextTurnReply) &&
    session?.status !== 'running'

  const applyConfigSnapshot = useCallback((cfg, fallback = null, ownerProviderId = '') => {
    if (!cfg) return
    setConfig(cfg)
    if (ownerProviderId) setConfigProviderId(ownerProviderId)
    const cur = cfg.current || cfg
    setSelectedModel(cur.model || fallback?.model || '')
    setSelectedEffort(cur.effort || fallback?.effort || '')
    setSelectedMode(cur.mode || fallback?.mode || '')
    setSelectedSandbox(cur.sandbox || fallback?.sandbox || '')
  }, [])

  // Bootstrap UAW + resume latest Quick Chat session by default
  useEffect(() => {
    let alive = true
    const boot = async () => {
      try {
        const data = await prefetchUawBootstrap({ force: false })
        if (!alive || !data) return
        setProviders(Array.isArray(data.providers) ? data.providers : [])
        setDefaultCwd(data.defaultCwd || '')
        setPendingRequests(Array.isArray(data.pendingRequests) ? data.pendingRequests : [])
        const quickSessions = (Array.isArray(data.sessions) ? data.sessions : [])
          .filter((s) => s && !s.archivedNative && s.workspaceOrigin?.workspace === 'quick-chat')
          .sort((a, b) => (Date.parse(b.updatedAt || b.createdAt || 0) || 0) - (Date.parse(a.updatedAt || a.createdAt || 0) || 0))
        if (quickSessions.length > 0 && !activeKeyRef.current) {
          const latest = quickSessions[0]
          setSessionKey(latest.sessionKey)
          if (latest.providerId) setProviderId(latest.providerId)
        } else {
          setLoading(false)
        }
      } catch (err) {
        if (alive) {
          setError(err?.message || '无法连接 Agent 服务')
          setLoading(false)
        }
      }
    }
    void boot()
    return () => {
      alive = false
    }
  }, [])

  const effectiveProviderIdRef = useRef(effectiveProviderId)
  effectiveProviderIdRef.current = effectiveProviderId
  const defaultCwdRef = useRef(defaultCwd)
  defaultCwdRef.current = defaultCwd
  const applyConfigSnapshotRef = useRef(applyConfigSnapshot)
  applyConfigSnapshotRef.current = applyConfigSnapshot

  // Load selected Quick Chat session detail
  useEffect(() => {
    let alive = true
    const seq = ++loadSeqRef.current
    try { loadAbortRef.current?.abort() } catch {}
    loadAbortRef.current = null
    if (!sessionKey) {
      if (sessionRef.current?.__optimisticCreate) {
        setLoading(false)
        return undefined
      }
      sessionRef.current = null
      activeKeyRef.current = ''
      setSession(null)
      setLoading(false)
      return undefined
    }
    if (sessionRef.current?.sessionKey === sessionKey && !sessionRef.current?.__optimisticCreate) {
      setLoading(false)
      return undefined
    }
    const cachedEntry = getCachedSessionDetail(sessionKey)
    const hasCached = Boolean(cachedEntry?.data && cachedEntry.data.sessionKey === sessionKey)
    if (hasCached) {
      setSession((prev) => {
        const next = mergeSessionSnapshotSafely(prev, cachedEntry.data)
        sessionRef.current = next
        return next
      })
      setLoading(false)
    } else {
      setLoading(true)
    }
    setError('')
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    loadAbortRef.current = controller
    uawRpc('sessions.load', { sessionKey, cwd: defaultCwd || undefined, optional: true, fast: true }, controller?.signal || null)
      .then((detail) => {
        if (!alive || loadSeqRef.current !== seq || controller?.signal?.aborted) return
        if (!detail || detail.exists === false) {
          if (sessionRef.current?.__optimisticCreate) return
          sessionRef.current = null
          setSession(null)
          return
        }
        setSession((prev) => {
          const next = mergeSessionSnapshotSafely(prev, detail)
          sessionRef.current = next
          return next
        })
        if (Array.isArray(detail.pendingRequests)) {
          setPendingRequests((prev) => [
            ...prev.filter((r) => r.sessionKey !== detail.sessionKey),
            ...detail.pendingRequests,
          ])
        }
        if (detail.providerId) setProviderId(detail.providerId)
        if (detail.config) {
          applyConfigSnapshot(detail.config, detail, detail.providerId || effectiveProviderIdRef.current)
        }
      })
      .catch((err) => {
        if (!alive || loadSeqRef.current !== seq || controller?.signal?.aborted || err?.name === 'AbortError') return
        if (!hasCached) setError(err?.message || '加载随心聊会话失败')
      })
      .finally(() => {
        if (loadAbortRef.current === controller) loadAbortRef.current = null
        if (alive && loadSeqRef.current === seq) setLoading(false)
      })
    return () => {
      alive = false
      try { controller?.abort() } catch {}
      if (loadAbortRef.current === controller) loadAbortRef.current = null
    }
  }, [sessionKey, defaultCwd, applyConfigSnapshot])

  // Load runtime model/effort/permission config
  const providerStatusState = providerMeta?.status?.state || ''
  useEffect(() => {
    if (!effectiveProviderId) return undefined
    let alive = true
    if (configProviderId && configProviderId !== effectiveProviderId) {
      setConfig(null)
      setSelectedModel('')
      setSelectedEffort('')
      setSelectedMode('')
      setSelectedSandbox('')
    }
    uawRpc('config.get', {
      providerId: effectiveProviderId,
      targetId: 'local',
      sessionKey: session?.__optimisticCreate ? null : session?.sessionKey || null,
    })
      .then((cfg) => {
        if (!alive || !cfg) return
        applyConfigSnapshot(cfg, null, effectiveProviderId)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [effectiveProviderId, session?.sessionKey, session?.__optimisticCreate, providerStatusState, applyConfigSnapshot])

  // Subscribe once per mount to UAW real-time SSE stream
  useEffect(() => {
    return subscribeUawStream({
      onEvent(ev) {
        if (!ev) return
        const { type, payload } = ev
        const curKey = activeKeyRef.current || sessionRef.current?.sessionKey
        const curProviderId = effectiveProviderIdRef.current
        if (type === 'session.event' && payload?.sessionKey && payload.sessionKey === curKey) {
          setSession((prev) => {
            const base = prev || {
              sessionKey: payload.sessionKey,
              providerId: curProviderId,
              targetId: 'local',
              cwd: defaultCwdRef.current,
              status: 'running',
              turns: [],
              workspaceOrigin: QUICK_CHAT_ORIGIN,
            }
            const next = applyLiveEventToSession(base, payload.event)
            sessionRef.current = next
            return next
          })
          if (payload.event?.type === 'session.config' && payload.event.config) {
            applyConfigSnapshotRef.current(payload.event.config)
          }
        } else if (type === 'provider.config' && payload?.config) {
          if (
            (curKey && payload.sessionKey === curKey) ||
            (!payload.sessionKey && payload.providerId === curProviderId)
          ) {
            applyConfigSnapshotRef.current(payload.config)
          }
        } else if (type === 'session.replaced' && payload?.session?.sessionKey && payload.previousSessionKey === curKey) {
          const nextSession = payload.session
          sessionRef.current = nextSession
          activeKeyRef.current = nextSession.sessionKey
          setSession(nextSession)
          setSessionKey(nextSession.sessionKey)
          if (Array.isArray(nextSession.pendingRequests)) {
            setPendingRequests((prev) => [
              ...prev.filter((r) => r.sessionKey !== curKey && r.sessionKey !== nextSession.sessionKey),
              ...nextSession.pendingRequests,
            ])
          }
        } else if (type === 'session.reloaded' && payload?.sessionKey === curKey && payload.session) {
          setSession((prev) => {
            const next = mergeSessionSnapshotSafely(prev, payload.session, { allowCompletion: true })
            sessionRef.current = next
            return next
          })
          if (Array.isArray(payload.session?.pendingRequests)) {
            setPendingRequests((prev) => [
              ...prev.filter((r) => r.sessionKey !== curKey),
              ...payload.session.pendingRequests,
            ])
          }
        } else if (type === 'stream.gap' && curKey) {
          void uawRpc('sessions.load', { sessionKey: curKey, fast: false })
            .then((fresh) => {
              if (fresh && (activeKeyRef.current || sessionRef.current?.sessionKey) === curKey) {
                setSession((prev) => {
                  const next = mergeSessionSnapshotSafely(prev, fresh, { allowCompletion: true })
                  sessionRef.current = next
                  return next
                })
                if (Array.isArray(fresh.pendingRequests)) {
                  setPendingRequests((prev) => [
                    ...prev.filter((r) => r.sessionKey !== curKey),
                    ...fresh.pendingRequests,
                  ])
                }
              }
            })
            .catch(() => {})
        } else if (type === 'session.updated' && payload?.sessionKey === curKey && payload.patch) {
          setSession((prev) => {
            const next = prev ? { ...prev, ...payload.patch } : prev
            sessionRef.current = next
            return next
          })
        } else if (type === 'session.queue' && payload?.sessionKey === curKey && Array.isArray(payload?.queue)) {
          setSession((prev) => {
            const next = prev ? { ...prev, queuedMessages: payload.queue, queuedCount: payload.queue.length } : prev
            sessionRef.current = next
            return next
          })
          if (payload.error) {
            setError(`待发队列消息发送失败：${payload.error}`)
          }
        } else if (type === 'interaction.requested' && payload?.request) {
          const req = payload.request
          setPendingRequests((prev) => [
            ...prev.filter((r) => r.requestId !== req.requestId),
            req,
          ])
          if (req.sessionKey === curKey) {
            const nextStatus = req.kind === 'user_input' ? 'waiting_input' : 'waiting_approval'
            setSession((prev) => {
              const next = prev ? { ...prev, status: nextStatus } : prev
              sessionRef.current = next
              return next
            })
          }
        } else if (type === 'interaction.resolved' && payload?.requestId) {
          setPendingRequests((prev) => prev.filter((r) => r.requestId !== payload.requestId))
          if (payload.sessionKey === curKey && payload.nextStatus) {
            setSession((prev) => {
              const next = prev ? { ...prev, status: payload.nextStatus } : prev
              sessionRef.current = next
              return next
            })
          }
        }
      },
    })
  }, [])

  // Handle native Swift context injection (Entry A = no context, Entry C = rich HTML + text, F1 = screenshot, Chrome = webpage)
  const applyIncomingContext = useCallback(
    (detail) => {
      if (!detail || typeof detail !== 'object') return
      const shouldAttach = Boolean(detail.attach)
      const incomingImage = typeof detail.imageDataBase64 === 'string' ? detail.imageDataBase64.trim() : ''
      const extracted = shouldAttach ? extractQuickChatSelection(detail) : null
      if (extracted) {
        setSelectionCtx(extracted)
        setSelectionExpanded(false)
      } else {
        setSelectionCtx(null)
        setSelectionExpanded(false)
      }

      if (shouldAttach && incomingImage) {
        const name = String(detail.imageName || 'screenshot.png').trim() || 'screenshot.png'
        const mimeType = String(detail.imageMimeType || 'image/png').trim() || 'image/png'
        const sourceApp = String(detail.sourceApp || '框选截屏').trim()
        const windowTitle = String(detail.windowTitle || '').trim()
        const token = Symbol('quick-chat-image')
        setImageCtx({
          token,
          dataUrl: incomingImage,
          name,
          mimeType,
          sourceApp,
          windowTitle,
          attachment: null,
          uploading: true,
          error: '',
        })
        const uploadPromise = uploadQuickChatDataUrl({ dataBase64: incomingImage, name, mimeType })
          .then((uploaded) => {
            setImageCtx((prev) =>
              prev && prev.token === token
                ? { ...prev, attachment: uploaded, uploading: false, error: '' }
                : prev,
            )
            return uploaded
          })
          .catch((err) => {
            setImageCtx((prev) =>
              prev && prev.token === token
                ? { ...prev, uploading: false, error: err?.message || '图片上传失败' }
                : prev,
            )
            throw err
          })
        imageUploadRef.current = { token, promise: uploadPromise }
      } else {
        imageUploadRef.current = null
        setImageCtx(null)
      }
      focusInput()
    },
    [focusInput],
  )

  useEffect(() => {
    window.__libraryQuickChatReady = true
    if (window.__libraryPendingQuickChatContext) {
      const pending = window.__libraryPendingQuickChatContext
      window.__libraryPendingQuickChatContext = null
      applyIncomingContext(pending)
    } else {
      try {
        const stageId = new URLSearchParams(window.location.search).get('stage')
        if (stageId) {
          fetch(`api/siling.quick-chat-stage?id=${encodeURIComponent(stageId)}`)
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => {
              if (data?.context) applyIncomingContext(data.context)
            })
            .catch(() => {})
          const cleanUrl = new URL(window.location.href)
          cleanUrl.searchParams.delete('stage')
          window.history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash)
        }
      } catch {
        // ignore URL parse error
      }
    }
    const onContext = (e) => applyIncomingContext(e?.detail)
    const onFocus = () => focusInput()
    window.addEventListener('siling:quick-chat-context', onContext)
    window.addEventListener('siling:quick-chat-focus', onFocus)
    return () => {
      window.removeEventListener('siling:quick-chat-context', onContext)
      window.removeEventListener('siling:quick-chat-focus', onFocus)
    }
  }, [applyIncomingContext, focusInput])

  const handleConfigPatch = useCallback(
    (patch) => {
      if (!patch || typeof patch !== 'object') return Promise.resolve()
      if (patch.model !== undefined) setSelectedModel(patch.model)
      if (patch.effort !== undefined) setSelectedEffort(patch.effort)
      if (patch.mode !== undefined) setSelectedMode(patch.mode)
      if (patch.sandbox !== undefined) setSelectedSandbox(patch.sandbox)
      const targetProvider = effectiveProviderId
      const targetSessionKey = sessionRef.current?.sessionKey || null
      const seq = ++configPatchSeqRef.current
      configPatchQueueRef.current = configPatchQueueRef.current
        .catch(() => {})
        .then(async () => {
          try {
            const updated = await uawRpc('config.update', {
              providerId: targetProvider,
              targetId: 'local',
              sessionKey: targetSessionKey,
              patch,
            })
            if (updated && configPatchSeqRef.current === seq) {
              applyConfigSnapshot(updated)
            }
          } catch (err) {
            if (configPatchSeqRef.current === seq) {
              setError(err?.message || '更新配置失败')
            }
          }
        })
      return configPatchQueueRef.current
    },
    [effectiveProviderId, applyConfigSnapshot],
  )

  const handleNewSession = useCallback(() => {
    loadSeqRef.current += 1
    try { loadAbortRef.current?.abort() } catch {}
    loadAbortRef.current = null
    creatingSessionRef.current = null
    setError('')
    setSessionKey('')
    setSession(null)
    activeKeyRef.current = ''
    sessionRef.current = null
    setProviderId('dsh')
    focusInput()
  }, [focusInput])

  const handleSwitchProvider = useCallback(
    (nextId) => {
      if (!nextId || nextId === effectiveProviderId) return
      // Start a clean session on the newly picked runtime while keeping existing session intact
      loadSeqRef.current += 1
      try { loadAbortRef.current?.abort() } catch {}
      loadAbortRef.current = null
      creatingSessionRef.current = null
      setError('')
      setSessionKey('')
      setSession(null)
      activeKeyRef.current = ''
      sessionRef.current = null
      setSelectedModel('')
      setSelectedEffort('')
      setSelectedMode('')
      setSelectedSandbox('')
      setProviderId(nextId)
      focusInput()
    },
    [effectiveProviderId, focusInput],
  )

  const ensureSessionForSend = useCallback(async () => {
    const existing = sessionRef.current
    if (existing?.sessionKey && !existing.__optimisticCreate) return existing
    const targetProvider = providerId || 'dsh'
    if (
      creatingSessionRef.current &&
      creatingSessionRef.current.providerId === targetProvider &&
      creatingSessionRef.current.promise
    ) {
      return creatingSessionRef.current.promise
    }
    loadSeqRef.current += 1
    try { loadAbortRef.current?.abort() } catch {}
    loadAbortRef.current = null
    const createPromise = uawRpc('sessions.create', {
      providerId: targetProvider,
      targetId: 'local',
      sessionId: targetProvider === 'dsh' ? makeQuickChatNativeId() : undefined,
      cwd: defaultCwd || undefined,
      model: selectedModel || undefined,
      effort: selectedEffort || undefined,
      mode: selectedMode || undefined,
      sandbox: selectedSandbox || undefined,
      workspaceOrigin: QUICK_CHAT_ORIGIN,
      rememberAsInitial: true,
    })
      .then((created) => {
        const prev = sessionRef.current
        const hydrated = prev
          ? mergeOptimisticTurnsIntoSession(created, {
              ...prev,
              turns: (prev.turns || []).map((t) =>
                t?.__optimistic ? { ...t, __optimisticStage: 'sending' } : t,
              ),
            })
          : created
        sessionRef.current = hydrated
        activeKeyRef.current = created.sessionKey
        setSession(hydrated)
        setSessionKey(created.sessionKey)
        return created
      })
      .finally(() => {
        if (creatingSessionRef.current?.promise === createPromise) {
          creatingSessionRef.current = null
        }
      })
    creatingSessionRef.current = { providerId: targetProvider, promise: createPromise }
    return createPromise
  }, [providerId, defaultCwd, selectedModel, selectedEffort, selectedMode, selectedSandbox])

  const sendMessage = useCallback(
    async ({ text = '', attachments = [], references = [] } = {}) => {
      const cleanAsk = String(text || '').trim()
      const activeSelObj = selectionCtx
      const activeSel = activeSelObj?.text ? String(activeSelObj.text).trim() : ''
      const activeImg = imageCtx
      if (!cleanAsk && !activeSel && !activeImg && !attachments.length && !references.length) return

      setError('')
      loadSeqRef.current += 1
      try { loadAbortRef.current?.abort() } catch {}
      loadAbortRef.current = null

      const sourceLine =
        activeImg && (activeImg.sourceApp || activeImg.windowTitle)
          ? `[截图来源：${[activeImg.sourceApp, activeImg.windowTitle].filter(Boolean).join(' · ')}]\n\n`
          : ''
      const basePrompt = activeSel
        ? formatQuotedSelectionPrompt(activeSelObj, cleanAsk)
        : cleanAsk || (activeImg ? '请查看这张截图并说明其中的核心内容。' : '')
      const finalPrompt = sourceLine ? `${sourceLine}${basePrompt}` : basePrompt

      const optimisticAtts = [
        ...(activeImg
          ? [
              activeImg.attachment || {
                id: 'opt-img',
                name: activeImg.name || 'screenshot.png',
                mimeType: activeImg.mimeType || 'image/png',
                isImage: true,
                dataUrl: activeImg.dataUrl,
              },
            ]
          : []),
        ...(Array.isArray(attachments) ? attachments : []),
      ]
      const hasRealSession = Boolean(sessionRef.current?.sessionKey && !sessionRef.current?.__optimisticCreate)
      const optTurn = createOptimisticTurn({
        text: finalPrompt,
        attachments: optimisticAtts,
        references,
        stage: hasRealSession ? 'sending' : 'creating',
      })

      // Clear pending selection & screenshot immediately so follow-ups feel instant
      if (activeSel) {
        setSelectionCtx(null)
        setSelectionExpanded(false)
      }
      const prevImageUpload = imageUploadRef.current
      if (activeImg) {
        imageUploadRef.current = null
        setImageCtx(null)
      }

      if (hasRealSession) {
        setSession((prev) => {
          const next = appendOptimisticTurn(prev, optTurn)
          sessionRef.current = next
          return next
        })
      } else {
        const pendingShell = {
          sessionKey: '',
          providerId: effectiveProviderId,
          targetId: 'local',
          title: cleanAsk.split(/\r?\n/)[0].slice(0, 60) || '随心聊',
          cwd: defaultCwd,
          status: 'running',
          turns: [optTurn],
          commands: config?.commands || [],
          workspaceOrigin: QUICK_CHAT_ORIGIN,
          __optimisticCreate: true,
        }
        sessionRef.current = pendingShell
        setSession(pendingShell)
      }

      try {
        let mergedAttachments = Array.isArray(attachments) ? [...attachments] : []
        if (activeImg) {
          let uploaded = activeImg.attachment
          if (!uploaded) {
            if (prevImageUpload?.token === activeImg.token) {
              uploaded = await prevImageUpload.promise
            } else {
              uploaded = await uploadQuickChatDataUrl({
                dataBase64: activeImg.dataUrl,
                name: activeImg.name,
                mimeType: activeImg.mimeType,
              })
            }
          }
          if (uploaded) {
            mergedAttachments = [uploaded, ...mergedAttachments]
          }
        }

        const active = await ensureSessionForSend()
        const res = await uawRpc('turns.send', {
          sessionKey: active.sessionKey,
          text: finalPrompt,
          attachments: mergedAttachments,
          references,
          model: selectedModel || undefined,
          effort: selectedEffort || undefined,
          mode: selectedMode || undefined,
          sandbox: selectedSandbox || undefined,
          workspaceOrigin: QUICK_CHAT_ORIGIN,
        })
        if (res?.command && !res?.turnId) {
          setSession((prev) => removeOptimisticTurn(prev, optTurn.id))
        }
      } catch (err) {
        setSession((prev) => {
          if (!prev) return null
          if (prev.__optimisticCreate) {
            sessionRef.current = null
            return null
          }
          const rolled = removeOptimisticTurn(prev, optTurn.id)
          sessionRef.current = rolled
          return rolled
        })
        if (activeSel) {
          setSelectionCtx((prev) => prev || activeSelObj)
        }
        if (activeImg) {
          setImageCtx((prev) => prev || activeImg)
          if (!imageUploadRef.current && prevImageUpload) imageUploadRef.current = prevImageUpload
        }
        setError(err?.message || '发送失败')
        throw err
      }
    },
    [
      selectionCtx,
      imageCtx,
      effectiveProviderId,
      defaultCwd,
      config?.commands,
      ensureSessionForSend,
      selectedModel,
      selectedEffort,
      selectedMode,
      selectedSandbox,
    ],
  )

  const handleClipPendingImage = useCallback(async () => {
    if (!imageCtx?.dataUrl) return
    setError('')
    try {
      const res = await fetch('api/siling.clip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session: 'quick-chat',
          op: 'uploadFiles',
          force: true,
          appName: imageCtx.sourceApp ? `${imageCtx.sourceApp} · 截屏` : '框选截屏',
          files: [
            {
              name: imageCtx.name || 'screenshot.png',
              mimeType: imageCtx.mimeType || 'image/png',
              contentBase64: stripDataUrlPrefix(imageCtx.dataUrl),
            },
          ],
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || '收入随手剪藏失败')
      if (typeof data.count === 'number') {
        postNativeQuickChat({ action: 'clipUpdated', count: data.count })
      }
      showNotice(`✓ 截图已收入随手剪藏（当前 #${data.count ?? ''}）`)
    } catch (err) {
      setError(err?.message || '截图收入随手剪藏失败')
    }
  }, [imageCtx, showNotice])

  const handleClipPendingWebpage = useCallback(async () => {
    if (!selectionCtx?.text) return
    setError('')
    try {
      const res = await fetch('api/siling.clip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session: 'quick-chat',
          op: 'add',
          force: true,
          text: selectionCtx.text,
          url: selectionCtx.pageUrl || '',
          appName: selectionCtx.sourceApp || '网页伴随',
          windowTitle: selectionCtx.windowTitle || '',
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || '收入随手剪藏失败')
      if (typeof data.count === 'number') {
        postNativeQuickChat({ action: 'clipUpdated', count: data.count })
      }
      showNotice(`✓ 网页内容已收入随手剪藏（当前 #${data.count ?? ''}）`)
    } catch (err) {
      setError(err?.message || '网页收入随手剪藏失败')
    }
  }, [selectionCtx, showNotice])

  const handleQuickAction = useCallback(
    (action) => {
      if (!action) return
      if (action.kind === 'clip-image') {
        void handleClipPendingImage()
        return
      }
      if (action.kind === 'clip-page') {
        void handleClipPendingWebpage()
        return
      }
      if (!action.prompt) return
      void sendMessage({ text: action.prompt }).catch(() => {})
    },
    [sendMessage, handleClipPendingImage, handleClipPendingWebpage],
  )

  const enqueueMessage = useCallback(
    async ({ text = '', attachments = [], references = [] } = {}) => {
      const cleanAsk = String(text || '').trim()
      if (!cleanAsk && !attachments.length && !references.length) return
      setError('')
      try {
        const active = await ensureSessionForSend()
        const res = await uawRpc('turns.enqueue', {
          sessionKey: active.sessionKey,
          text: cleanAsk,
          attachments,
          references,
          model: selectedModel || undefined,
          effort: selectedEffort || undefined,
          mode: selectedMode || undefined,
          sandbox: selectedSandbox || undefined,
          workspaceOrigin: QUICK_CHAT_ORIGIN,
        })
        if (Array.isArray(res?.queue)) {
          setSession((prev) =>
            prev && prev.sessionKey === active.sessionKey
              ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length }
              : prev,
          )
        }
      } catch (err) {
        setError(err?.message || '加入队列失败')
        throw err
      }
    },
    [ensureSessionForSend, selectedModel, selectedEffort, selectedMode, selectedSandbox],
  )

  const preemptMessage = useCallback(
    async ({ text = '', attachments = [], references = [] } = {}) => {
      const cleanAsk = String(text || '').trim()
      if (!cleanAsk && !attachments.length && !references.length) return
      setError('')
      try {
        const active = await ensureSessionForSend()
        const res = await uawRpc('turns.preempt', {
          sessionKey: active.sessionKey,
          text: cleanAsk,
          attachments,
          references,
          model: selectedModel || undefined,
          effort: selectedEffort || undefined,
          mode: selectedMode || undefined,
          sandbox: selectedSandbox || undefined,
          workspaceOrigin: QUICK_CHAT_ORIGIN,
        })
        if (Array.isArray(res?.queue)) {
          setSession((prev) =>
            prev && prev.sessionKey === active.sessionKey
              ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length }
              : prev,
          )
        }
      } catch (err) {
        setError(err?.message || '插队发送失败')
        throw err
      }
    },
    [ensureSessionForSend, selectedModel, selectedEffort, selectedMode, selectedSandbox],
  )

  const handleRemoveQueued = useCallback(async (itemId) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    const res = await uawRpc('turns.queue.remove', { sessionKey: key, itemId })
    if (Array.isArray(res?.queue)) {
      setSession((prev) => (prev ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length } : prev))
    }
  }, [])

  const handleUpdateQueued = useCallback(async (itemId, patch) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    const res = await uawRpc('turns.queue.update', { sessionKey: key, itemId, ...patch })
    if (Array.isArray(res?.queue)) {
      setSession((prev) => (prev ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length } : prev))
    }
  }, [])

  const handleSendQueuedNow = useCallback(async (itemId, opts = {}) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    setError('')
    const res = await uawRpc('turns.queue.sendNow', { sessionKey: key, itemId, mode: opts.mode || 'auto' })
    if (Array.isArray(res?.queue)) {
      setSession((prev) => (prev ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length } : prev))
    }
  }, [])

  const handleMoveQueued = useCallback(async (itemId, toIndex) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    const res = await uawRpc('turns.queue.reorder', { sessionKey: key, itemId, toIndex })
    if (Array.isArray(res?.queue)) {
      setSession((prev) => (prev ? { ...prev, queuedMessages: res.queue, queuedCount: res.queue.length } : prev))
    }
  }, [])

  const handleClearQueue = useCallback(async () => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    await uawRpc('turns.queue.clear', { sessionKey: key })
    setSession((prev) => (prev ? { ...prev, queuedMessages: [], queuedCount: 0 } : prev))
  }, [])

  const handleSteer = useCallback(async ({ text = '', attachments = [], references = [] } = {}) => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    await uawRpc('turns.steer', { sessionKey: key, text, attachments, references })
  }, [])

  const handleInterrupt = useCallback(async () => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current
    if (!key) return
    await uawRpc('turns.interrupt', { sessionKey: key }).catch(() => {})
  }, [])

  const handleRespondApproval = useCallback(async (requestId, decision) => {
    await uawRpc('approvals.respond', { requestId, decision })
  }, [])

  const handleRespondUserInput = useCallback(async (requestId, answers) => {
    await uawRpc('userInput.respond', { requestId, answers })
  }, [])

  const handleOpenInAgentBase = useCallback(() => {
    const key = sessionRef.current?.sessionKey || activeKeyRef.current || ''
    if (postNativeQuickChat({ action: 'openInAgentBase', sessionKey: key })) {
      return
    }
    const hash = key
      ? `#workspace=agents&session=${encodeURIComponent(key)}`
      : '#workspace=agents'
    window.open(`/${hash}`, '_blank', 'noopener')
  }, [])

  const handleClipTurn = useCallback(
    async ({ userText, assistantText }) => {
      const answer = String(assistantText || '').trim()
      if (!answer) return
      const question = String(userText || '').trim()
      const markdown = question ? `**提问**\n\n${question}\n\n**回答**\n\n${answer}` : answer
      const title = sessionRef.current?.title && sessionRef.current.title !== '新会话'
        ? `随心聊 · ${sessionRef.current.title}`
        : '随心聊问答'
      const res = await fetch('api/siling.clip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session: 'quick-chat',
          op: 'add',
          text: markdown,
          appName: '随心聊',
          windowTitle: title,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(data?.error || '收入随手剪藏失败')
        throw new Error(data?.error || '收入随手剪藏失败')
      }
      if (typeof data.count === 'number') {
        postNativeQuickChat({ action: 'clipUpdated', count: data.count })
      }
      showNotice(`✓ 已收入随手剪藏（当前 #${data.count ?? ''}）`)
    },
    [showNotice],
  )

  const displaySession = session || {
    sessionKey: sessionKey || '',
    providerId: effectiveProviderId,
    title: '',
    cwd: defaultCwd,
    status: 'idle',
    turns: [],
    commands: config?.commands || [],
    workspaceOrigin: QUICK_CHAT_ORIGIN,
  }
  const hasTurns = (displaySession.turns || []).length > 0 || (displaySession.inheritedTurns || []).length > 0
  const hasSelection = Boolean(selectionCtx?.text)
  const hasImage = Boolean(imageCtx?.dataUrl)
  const isWebpageContext = Boolean(selectionCtx?.contextKind === 'webpage' || selectionCtx?.pageUrl)
  const activeSelectionActions = isWebpageContext ? WEBPAGE_QUICK_ACTIONS : SELECTION_QUICK_ACTIONS

  const { isDragActive: isQuickChatFileDrag, dropZoneProps: quickChatDropProps } = useFileDropZone({
    enabled: true,
    preventNavigation: true,
    stopPropagation: true,
    onDropFiles: (dropRes) => {
      void composerRef.current?.addFiles?.(dropRes)
    },
  })

  return (
    <div
      className={'qchat-root' + (isQuickChatFileDrag ? ' is-file-dragging' : '')}
      data-quick-chat="true"
      data-acw-provider={effectiveProviderId}
      {...quickChatDropProps}
    >
      <UawFileDropOverlay active={isQuickChatFileDrag} compact />
      {/* Compact Header */}
      <header className="qchat-header">
        <div className="qchat-header-left">
          <span
            className={'qchat-brand' + (isNativeWebView ? ' is-compact' : '')}
            title="随心聊 · 对话自动归档到 Agent 工作台「随心聊」分组"
          >
            <SparklesIcon size={13} />
            {!isNativeWebView && <span>随心聊</span>}
          </span>
          <div className="acw-runtime-pills qchat-runtime-pills" role="group" aria-label="切换运行时">
            {runnableProviders.map((p) => {
              const active = p.id === effectiveProviderId
              const offline = p.status?.state === 'unavailable'
              return (
                <button
                  key={p.id}
                  type="button"
                  className={
                    'acw-rt-pill' + (active ? ' is-active' : '') + (offline ? ' is-offline' : '')
                  }
                  data-qchat-runtime={p.id}
                  title={`${p.name || p.id}${p.status?.message ? ` · ${p.status.message}` : ''}`}
                  onClick={() => handleSwitchProvider(p.id)}
                >
                  <RuntimeMark providerId={p.id} size={11} />
                  <span>{p.shortName || p.name || p.id}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="qchat-header-actions">
          <button
            type="button"
            className="qchat-head-btn is-primary"
            data-qchat-action="new-session"
            title="开启新对话（旧对话保留在 Agent 工作台「随心聊」分组）"
            onClick={handleNewSession}
          >
            <PlusIcon size={12} />
            <span>新对话</span>
          </button>
          <button
            type="button"
            className="qchat-head-btn"
            data-qchat-action="open-agent-base"
            title="在 Agent 工作台继续此对话"
            onClick={handleOpenInAgentBase}
          >
            <ExternalLinkIcon size={12} />
            <span>工作台</span>
          </button>
        </div>
      </header>

      {effectiveProviderId === 'dsh' &&
        config &&
        configProviderId === 'dsh' &&
        (!config.models || config.models.length === 0) && (
          <div className="acw-config-hint qchat-banner" role="note">
            <span>DSH 尚未配置模型 / API Key，可在工作台设置中配置或切换上方其他运行时</span>
          </div>
        )}

      {error && (
        <div className="acw-error-banner qchat-banner" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')}>
            <CloseIcon size={11} />
          </button>
        </div>
      )}

      {notice && (
        <div className="qchat-notice" role="status">
          {notice}
        </div>
      )}

      {/* Timeline or clean compact welcome */}
      <div className="qchat-body">
        {loading && !session ? (
          <div className="acw-loading">正在连接随心聊…</div>
        ) : hasTurns ? (
          <UawTimeline
            compact
            session={displaySession}
            providerMeta={providerMeta}
            detailMode={detailMode}
            pendingRequests={sessionPendingRequests}
            onOpenFile={() => handleOpenInAgentBase()}
            onJumpSession={(key) => {
              if (!postNativeQuickChat({ action: 'openInAgentBase', sessionKey: key })) {
                window.open(`/#workspace=agents&session=${encodeURIComponent(key)}`, '_blank', 'noopener')
              }
            }}
            onRespondApproval={handleRespondApproval}
            onRespondUserInput={handleRespondUserInput}
            onClipTurn={handleClipTurn}
          />
        ) : (
          <div className="qchat-empty">
            <div className="qchat-empty-icon">
              <SparklesIcon size={22} />
            </div>
            <h3>随心聊</h3>
            <p>
              默认使用 <strong>{providerMeta?.name || 'DSH 内置'}</strong>，随时提问、边看边查；
              <br />
              划词后按 <code>⌥S</code> 带入文字，框选按 <code>F1</code> 带图直问。
            </p>
          </div>
        )}
      </div>

      {/* Screenshot / Selection / Webpage context cards + quick actions */}
      <div className="qchat-composer-dock">
        {hasImage && (
          <div className="qchat-selection-card qchat-image-card" data-qchat-image-card="">
            <div className="qchat-image-row">
              <img
                src={imageCtx.dataUrl}
                alt={imageCtx.name || '截屏预览'}
                className="qchat-image-thumb"
              />
              <div className="qchat-image-meta">
                <div className="qchat-image-meta-top">
                  <span className="qchat-selection-badge">截屏图像</span>
                  <span className="qchat-selection-count">
                    {imageCtx.uploading
                      ? '准备附件中…'
                      : imageCtx.error
                        ? '上传失败'
                        : [imageCtx.sourceApp, imageCtx.windowTitle].filter(Boolean).join(' · ') || imageCtx.name}
                  </span>
                </div>
                <div className="qchat-quick-actions" role="group" aria-label="截屏快捷指令">
                  {SCREENSHOT_QUICK_ACTIONS.map((act) => (
                    <button
                      key={act.id}
                      type="button"
                      className="qchat-qa-pill"
                      data-qchat-qa={act.id}
                      disabled={imageCtx.uploading && !act.kind}
                      onClick={() => handleQuickAction(act)}
                    >
                      {act.label}
                    </button>
                  ))}
                </div>
              </div>
              <button
                type="button"
                className="qchat-selection-clear"
                aria-label="移除截图"
                title="移除截图"
                onClick={() => {
                  imageUploadRef.current = null
                  setImageCtx(null)
                }}
              >
                <CloseIcon size={11} />
              </button>
            </div>
          </div>
        )}

        {hasSelection && (
          <div className="qchat-selection-card" data-qchat-selection-card="">
            <div className="qchat-selection-head">
              <button
                type="button"
                className="qchat-selection-toggle"
                onClick={() => setSelectionExpanded((v) => !v)}
                aria-expanded={selectionExpanded}
              >
                {selectionExpanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                <span className="qchat-selection-badge">
                  {isWebpageContext ? '网页正文' : '已选片段'}
                </span>
                <span className="qchat-selection-count">{selectionCtx.text.length} 字</span>
                {!selectionExpanded && (
                  <span className="qchat-selection-preview">
                    {selectionCtx.windowTitle && isWebpageContext
                      ? selectionCtx.windowTitle
                      : clipPreviewLine(selectionCtx.plainText || selectionCtx.text)}
                  </span>
                )}
              </button>
              <button
                type="button"
                className="qchat-selection-clear"
                aria-label="移除已选片段"
                title="移除已选片段"
                onClick={() => {
                  setSelectionCtx(null)
                  setSelectionExpanded(false)
                }}
              >
                <CloseIcon size={11} />
              </button>
            </div>
            {isWebpageContext && selectionCtx.pageUrl && (
              <a
                href={selectionCtx.pageUrl}
                target="_blank"
                rel="noreferrer"
                className="qchat-webpage-url"
                title={selectionCtx.pageUrl}
              >
                {selectionCtx.pageUrl}
              </a>
            )}
            {selectionExpanded && (
              <div className="qchat-selection-full" data-qchat-selection-full="">
                <Markdown text={selectionCtx.text} />
              </div>
            )}
            <div className="qchat-quick-actions" role="group" aria-label="快捷指令">
              {activeSelectionActions.map((act) => (
                <button
                  key={act.id}
                  type="button"
                  className="qchat-qa-pill"
                  data-qchat-qa={act.id}
                  onClick={() => handleQuickAction(act)}
                >
                  {act.label}
                </button>
              ))}
            </div>
          </div>
        )}

        <UawComposer
          ref={composerRef}
          variant="docked"
          compact
          inputRef={inputRef}
          externalDragActive={isQuickChatFileDrag}
          providerMeta={providerMeta}
          session={displaySession}
          config={config}
          selectedModel={selectedModel}
          selectedEffort={selectedEffort}
          selectedMode={selectedMode}
          selectedSandbox={selectedSandbox}
          onSelectModel={(m) => void handleConfigPatch({ model: m })}
          onSelectEffort={(ef) => void handleConfigPatch({ effort: ef })}
          onSelectMode={(md) => void handleConfigPatch({ mode: md })}
          onSelectSandbox={(sb) => void handleConfigPatch({ sandbox: sb })}
          onPermissionChange={(patch) => void handleConfigPatch(patch)}
          draftText={draft}
          onDraftChange={setDraft}
          submitDisabled={Boolean(session?.__optimisticCreate)}
          allowReplyWhileWaiting={hasOnlyNextTurnInput}
          onSend={sendMessage}
          onEnqueue={enqueueMessage}
          onPreempt={preemptMessage}
          queuedMessages={displaySession?.queuedMessages || []}
          onRemoveQueued={handleRemoveQueued}
          onUpdateQueued={handleUpdateQueued}
          onSendQueuedNow={handleSendQueuedNow}
          onMoveQueued={handleMoveQueued}
          onClearQueue={handleClearQueue}
          onSteer={handleSteer}
          onInterrupt={handleInterrupt}
          placeholder={
            hasImage
              ? '针对上方截图提问，或直接点「解释这张图 / 提取公式 / 提取表格」…'
              : hasSelection
                ? isWebpageContext
                  ? '针对这篇网页内容提问，或直接点「总结本页要点 / 深度解读」…'
                  : '针对上方选区输入问题，或直接点「解释这段 / 翻译」…'
                : '随时问点什么…（Enter 发送，Esc 收起）'
          }
        />
      </div>
    </div>
  )
}
