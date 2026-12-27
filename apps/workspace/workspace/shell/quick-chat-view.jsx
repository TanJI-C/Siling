/**
 * QuickChatView — Lightweight standalone floating AI Q&A window (`?view=quick-chat`).
 *
 * Powered by the unified `useUawChatSession` and `useUawFind` hooks so「随心聊」
 * shares 100% consistent behavior with Main `Agent 工作台` and embedded
 * `AgentChatWindow` (optimistic send, queue/preempt with screenshot & selection
 * context, quote ⌘L, side-question ⌘E, edit-and-resend, reply branching,
 * in-chat find ⌘F, shared detailMode, and ErrorBoundary resilience), while
 * preserving native macOS `Siling.app` `QuickChatPanel` context injection.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { extractClipContent } from '../capture/clip-markdown.mjs'
import { Markdown } from '../shared/markdown.jsx'
import { WorkspaceErrorBoundary } from '../shared/error-boundary.jsx'
import { getCachedBootstrap, prefetchUawBootstrap } from '../agents/uaw-api.mjs'
import { UawComposer } from '../agents/uaw-composer.jsx'
import { UawFileDropOverlay, useFileDropZone } from '../agents/uaw-file-drop-zone.jsx'
import { UawImageLightbox } from '../agents/uaw-image-lightbox.jsx'
import { isSafePreviewImageSrc, resolveRenderableImageSrc } from '../agents/uaw-image-preview.mjs'
import { UawFindBar } from '../agents/uaw-find-bar.jsx'
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ExternalLinkIcon,
  ListChecksIcon,
  PlusIcon,
  RuntimeMark,
  SearchIcon,
  SparklesIcon,
} from '../agents/uaw-icons.jsx'
import { UawTimeline } from '../agents/uaw-timeline.jsx'
import { getDetailModeMeta } from '../agents/uaw-chat-session-core.mjs'
import { useUawChatSession } from '../agents/use-uaw-chat-session.mjs'
import { useUawFind } from '../agents/use-uaw-find.mjs'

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
  const [booting, setBooting] = useState(true)
  const [notice, setNotice] = useState('')

  // Selection / webpage context (populated via ⌥S or Chrome Web Companion)
  const [selectionCtx, setSelectionCtx] = useState(null)
  const [selectionExpanded, setSelectionExpanded] = useState(false)
  // Screenshot / image context (populated via F1 screenshot, pinned image, or clipboard history image)
  const [imageCtx, setImageCtx] = useState(null)
  const [previewImage, setPreviewImage] = useState(null)

  const selectionCtxRef = useRef(selectionCtx)
  selectionCtxRef.current = selectionCtx
  const imageCtxRef = useRef(imageCtx)
  imageCtxRef.current = imageCtx
  const imageUploadRef = useRef(null)
  const bodyRef = useRef(null)
  const inputRef = useRef(null)
  const composerRef = useRef(null)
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

  useEffect(() => {
    if (!imageCtx) setPreviewImage(null)
  }, [imageCtx])

  const focusInput = useCallback(() => {
    requestAnimationFrame(() => {
      inputRef.current?.focus?.()
    })
  }, [])

  // Unified payload preparation shared identically by send, enqueue, and preempt!
  const prepareQuickChatPayload = useCallback(
    async ({ text = '', attachments = [], references = [], quotes = [] } = {}) => {
      const cleanAsk = String(text || '').trim()
      const activeSelObj = selectionCtxRef.current
      const activeSel = activeSelObj?.text ? String(activeSelObj.text).trim() : ''
      const activeImg = imageCtxRef.current
      const cleanQuotes = Array.isArray(quotes) ? quotes : []
      if (
        !cleanAsk &&
        !activeSel &&
        !activeImg &&
        !attachments.length &&
        !references.length &&
        !cleanQuotes.length
      ) {
        return null
      }

      const sourceLine =
        activeImg && (activeImg.sourceApp || activeImg.windowTitle)
          ? `[截图来源：${[activeImg.sourceApp, activeImg.windowTitle].filter(Boolean).join(' · ')}]\n\n`
          : ''
      const basePrompt = activeSel
        ? formatQuotedSelectionPrompt(activeSelObj, cleanAsk)
        : cleanAsk || (activeImg ? '请查看这张截图并说明其中的核心内容。' : '')
      const finalPrompt = sourceLine ? `${sourceLine}${basePrompt}` : basePrompt

      const optimisticAttachments = [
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
        ...attachments,
      ]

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

      return {
        text: finalPrompt,
        attachments,
        optimisticAttachments,
        references,
        quotes: cleanQuotes,
        resolveAttachments: async () => {
          let merged = [...attachments]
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
              merged = [uploaded, ...merged]
            }
          }
          return merged
        },
        rollback: () => {
          if (activeSel) {
            setSelectionCtx((prev) => prev || activeSelObj)
          }
          if (activeImg) {
            setImageCtx((prev) => prev || activeImg)
            if (!imageUploadRef.current && prevImageUpload) imageUploadRef.current = prevImageUpload
          }
        },
      }
    },
    [],
  )

  const handleSessionResolved = useCallback((resolved) => {
    if (resolved?.sessionKey) {
      setSessionKey(resolved.sessionKey)
      if (resolved.providerId) setProviderId(resolved.providerId)
    }
  }, [])

  const chat = useUawChatSession({
    workspaceId: 'quick-chat',
    cwd: defaultCwd,
    sessionKey,
    makeNativeSessionId: makeQuickChatNativeId,
    providerId,
    isExistingSession: false,
    defaultTitle: '随心聊',
    workspaceOrigin: QUICK_CHAT_ORIGIN,
    providers,
    externalPendingRequests: pendingRequests,
    initialLoading: true,
    preparePayload: prepareQuickChatPayload,
    onSessionResolved: handleSessionResolved,
    onProviderDetected: (pid) => {
      if (pid) setProviderId(pid)
    },
    inputRef,
  })

  const find = useUawFind({
    containerRef: bodyRef,
    active: true,
    scopeKey: chat.displaySession.sessionKey || sessionKey || 'quick-chat',
    contentDeps: [chat.session, chat.detailMode],
    enableShortcut: true,
    shortcutScopeRef: null,
  })

  // Keep DSH built-in first so Quick Chat's default runtime is immediately obvious
  const orderedProviders = useMemo(() => {
    return [...chat.runnableProviders].sort((a, b) => {
      if (a.id === 'dsh') return -1
      if (b.id === 'dsh') return 1
      return 0
    })
  }, [chat.runnableProviders])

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
          .sort(
            (a, b) =>
              (Date.parse(b.updatedAt || b.createdAt || 0) || 0) -
              (Date.parse(a.updatedAt || a.createdAt || 0) || 0),
          )
        if (quickSessions.length > 0 && !chat.activeKeyRef.current) {
          const latest = quickSessions[0]
          setSessionKey(latest.sessionKey)
          if (latest.providerId) setProviderId(latest.providerId)
        } else {
          chat.setLoading(false)
        }
      } catch (err) {
        if (alive) {
          chat.setError(err?.message || '无法连接 Agent 服务')
          chat.setLoading(false)
        }
      } finally {
        if (alive) setBooting(false)
      }
    }
    void boot()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  const handleNewSession = useCallback(() => {
    chat.resetSession()
    setSessionKey('')
    focusInput()
  }, [chat, focusInput])

  const handleSwitchProvider = useCallback(
    (nextId) => {
      if (!nextId || nextId === chat.effectiveProviderId) return
      chat.resetSession()
      setSessionKey('')
      setProviderId(nextId)
      focusInput()
    },
    [chat, focusInput],
  )

  const handleClipPendingImage = useCallback(async () => {
    if (!imageCtx?.dataUrl) return
    chat.setError('')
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
      chat.setError(err?.message || '截图收入随手剪藏失败')
    }
  }, [imageCtx, chat, showNotice])

  const handleClipPendingWebpage = useCallback(async () => {
    if (!selectionCtx?.text) return
    chat.setError('')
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
      chat.setError(err?.message || '网页收入随手剪藏失败')
    }
  }, [selectionCtx, chat, showNotice])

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
      const task = chat.isRunning
        ? chat.enqueueMessage({ text: action.prompt })
        : chat.sendMessage({ text: action.prompt })
      void Promise.resolve(task).catch(() => {})
    },
    [chat, handleClipPendingImage, handleClipPendingWebpage],
  )

  const handleOpenInAgentBase = useCallback(() => {
    const key = chat.sessionRef.current?.sessionKey || chat.activeKeyRef.current || ''
    if (postNativeQuickChat({ action: 'openInAgentBase', sessionKey: key })) {
      return
    }
    const hash = key
      ? `#workspace=agents&session=${encodeURIComponent(key)}`
      : '#workspace=agents'
    window.open(`/${hash}`, '_blank', 'noopener')
  }, [chat.sessionRef, chat.activeKeyRef])

  const handleClipTurn = useCallback(
    async ({ userText, assistantText }) => {
      const answer = String(assistantText || '').trim()
      if (!answer) return
      const question = String(userText || '').trim()
      const markdown = question ? `**提问**\n\n${question}\n\n**回答**\n\n${answer}` : answer
      const title =
        chat.sessionRef.current?.title && chat.sessionRef.current.title !== '新会话'
          ? `随心聊 · ${chat.sessionRef.current.title}`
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
        chat.setError(data?.error || '收入随手剪藏失败')
        throw new Error(data?.error || '收入随手剪藏失败')
      }
      if (typeof data.count === 'number') {
        postNativeQuickChat({ action: 'clipUpdated', count: data.count })
      }
      showNotice(`✓ 已收入随手剪藏（当前 #${data.count ?? ''}）`)
    },
    [chat, showNotice],
  )

  const displaySession = chat.displaySession
  const hasTurns =
    (displaySession.turns || []).length > 0 || (displaySession.inheritedTurns || []).length > 0
  const hasSelection = Boolean(selectionCtx?.text)
  const hasImage = Boolean(imageCtx?.dataUrl)
  const isWebpageContext = Boolean(selectionCtx?.contextKind === 'webpage' || selectionCtx?.pageUrl)
  const activeSelectionActions = isWebpageContext ? WEBPAGE_QUICK_ACTIONS : SELECTION_QUICK_ACTIONS
  const detailMeta = getDetailModeMeta(chat.detailMode)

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
      data-acw-provider={chat.effectiveProviderId}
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
            {orderedProviders.map((p) => {
              const active = p.id === chat.effectiveProviderId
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
            className={'qchat-head-btn is-icon' + (chat.detailMode !== 'standard' ? ' is-active' : '')}
            data-qchat-action="detail-mode"
            data-detail-mode={chat.detailMode}
            aria-label={`工作细节展示：${detailMeta.label}（点击切换）`}
            title={`工作细节：${detailMeta.label}${detailMeta.sub ? ` · ${detailMeta.sub}` : ''}（点击切换，与主工作台同步）`}
            onClick={() => chat.cycleDetailMode()}
          >
            <ListChecksIcon size={12} />
          </button>
          <button
            type="button"
            className={'qchat-head-btn is-icon' + (find.findOpen ? ' is-active' : '')}
            data-uaw-find-toggle=""
            data-qchat-action="find"
            aria-label="在当前对话中查找关键词"
            aria-pressed={find.findOpen}
            title={find.findOpen ? '关闭查找 (Esc)' : '查找对话内容 (⌘F)'}
            onClick={() => find.toggleFindBar()}
          >
            <SearchIcon size={12} />
          </button>
          <button
            type="button"
            className="qchat-head-btn is-primary"
            data-qchat-action="new-session"
            aria-label="开启新对话"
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
            aria-label="在 Agent 工作台继续"
            title="在 Agent 工作台继续此对话"
            onClick={handleOpenInAgentBase}
          >
            <ExternalLinkIcon size={12} />
            <span>工作台</span>
          </button>
        </div>
      </header>

      {chat.effectiveProviderId === 'dsh' &&
        chat.config &&
        chat.configProviderId === 'dsh' &&
        (!chat.config.models || chat.config.models.length === 0) && (
          <div className="acw-config-hint qchat-banner" role="note">
            <span>DSH 尚未配置模型 / API Key，可在工作台设置中配置或切换上方其他运行时</span>
          </div>
        )}

      {chat.error && (
        <div className="acw-error-banner qchat-banner" role="alert">
          <span>{chat.error}</span>
          <button type="button" aria-label="关闭错误提示" onClick={() => chat.setError('')}>
            <CloseIcon size={11} />
          </button>
        </div>
      )}

      {notice && (
        <div className="qchat-notice" role="status">
          {notice}
        </div>
      )}

      {/* Timeline + In-Chat Find Bar + ErrorBoundary */}
      <div className="qchat-body" ref={bodyRef}>
        <UawFindBar {...find.findBarProps} />
        {(booting || chat.loading) && !chat.session ? (
          <div className="acw-loading">正在连接随心聊…</div>
        ) : hasTurns ? (
          <WorkspaceErrorBoundary
            title="随心聊对话渲染出错"
            resetKey={displaySession.sessionKey || sessionKey}
            compact
          >
            <UawTimeline
              compact
              session={displaySession}
              providerMeta={chat.providerMeta}
              detailMode={chat.detailMode}
              pendingRequests={chat.sessionPendingRequests}
              onOpenFile={() => handleOpenInAgentBase()}
              onJumpSession={(key) => {
                if (key) setSessionKey(key)
              }}
              onBranchTurn={chat.handleBranchTurn}
              onEditResendTurn={chat.handleEditResendTurn}
              onRespondApproval={chat.handleRespondApproval}
              onRespondUserInput={chat.handleRespondUserInput}
              onQuoteSelection={chat.handleQuoteSelection}
              onClipTurn={handleClipTurn}
              findQuery={find.activeFindQuery}
              findCaseSensitive={find.findCaseSensitive}
            />
          </WorkspaceErrorBoundary>
        ) : (
          <div className="qchat-empty">
            <div className="qchat-empty-icon">
              <SparklesIcon size={22} />
            </div>
            <h3>随心聊</h3>
            <p>
              默认使用 <strong>{chat.providerMeta?.name || 'DSH 内置'}</strong>，随时提问、边看边查；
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
              {(() => {
                const imgSrc = isSafePreviewImageSrc(imageCtx.dataUrl)
                  ? imageCtx.dataUrl.trim()
                  : resolveRenderableImageSrc({
                      isImage: true,
                      assetUrl: imageCtx.attachment?.assetUrl,
                    })
                const thumbImg = (
                  <img
                    src={imageCtx.dataUrl}
                    alt={imageCtx.name || '截屏预览'}
                    className="qchat-image-thumb"
                  />
                )
                return imgSrc ? (
                  <button
                    type="button"
                    className="qchat-image-thumb-btn"
                    data-qchat-image-preview=""
                    aria-label={imageCtx.name ? `放大查看截图：${imageCtx.name}` : '放大查看截图'}
                    title="点击放大查看"
                    onClick={() => setPreviewImage({ src: imgSrc, name: imageCtx.name || 'screenshot.png' })}
                  >
                    {thumbImg}
                  </button>
                ) : (
                  thumbImg
                )
              })()}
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
          providerMeta={chat.providerMeta}
          session={displaySession}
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
          queuedMessages={displaySession?.queuedMessages || []}
          onRemoveQueued={chat.handleRemoveQueued}
          onUpdateQueued={chat.handleUpdateQueued}
          onSendQueuedNow={chat.handleSendQueuedNow}
          onMoveQueued={chat.handleMoveQueued}
          onClearQueue={chat.handleClearQueue}
          onSteer={chat.handleSteer}
          onInterrupt={chat.handleInterrupt}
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

      <UawImageLightbox image={previewImage} onClose={() => setPreviewImage(null)} />
    </div>
  )
}
