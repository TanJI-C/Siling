import React, { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { EditorView } from '@codemirror/view'
import { editorViewCtx } from '@milkdown/kit/core'
import { Plugin, PluginKey } from '@milkdown/kit/prose/state'
import { $prose } from '@milkdown/kit/utils'
import {
  applyCrepeReplaceAll,
  createSilingCrepeBuilder,
  formatCrepe,
  handleCrepeSharedKeyDown,
  handleMultiCharPrefix,
  serializeCrepeDoc,
} from './crepe-shared.mjs'
import {
  ScratchTabStateCache,
  applyGoToLine,
  applySearchQueryToView,
  buildSearchQuery,
  clearSearchInView,
  computeSearchStats,
  createGutterExtensions,
  createScratchEditorState,
  createWrapExtension,
  gutterCompartment,
  indentCompartment,
  indentUnitForLanguage,
  langCompartment,
  languageExtension,
  parseGoToLineInput,
  runSearchCommand,
  syncExternalContent,
  wrapCompartment,
} from './scratchpad-editor.mjs'
import { Markdown } from '../shell/markdown.jsx'
import { createImeCompositionTracker } from '../shell/ime-guard.mjs'
import { subscribeWorkspaceUpdates } from '../agents/uaw-api.mjs'

const DEFAULT_LANGUAGES = [
  { id: 'markdown', label: 'Markdown', short: 'MD' },
  { id: 'plaintext', label: 'Plain Text', short: 'TXT' },
  { id: 'python', label: 'Python', short: 'PY' },
  { id: 'javascript', label: 'JavaScript', short: 'JS' },
  { id: 'typescript', label: 'TypeScript', short: 'TS' },
  { id: 'json', label: 'JSON', short: 'JSON' },
  { id: 'yaml', label: 'YAML', short: 'YAML' },
  { id: 'shell', label: 'Shell', short: 'SH' },
  { id: 'sql', label: 'SQL', short: 'SQL' },
  { id: 'cpp', label: 'C / C++', short: 'C++' },
  { id: 'rust', label: 'Rust', short: 'RS' },
  { id: 'go', label: 'Go', short: 'GO' },
  { id: 'html', label: 'HTML', short: 'HTML' },
  { id: 'css', label: 'CSS', short: 'CSS' },
  { id: 'latex', label: 'LaTeX', short: 'TeX' },
]

const PROMOTE_GROUPS = ['专题笔记', '每日日志', '外部资料']
const scratchCrepePluginKey = new PluginKey('SILING_SCRATCHPAD_CREPE_INTEGRATION')

function safeRandomId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch {
    // ignore
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

function formatClosedTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d)
}

function suggestLocalTitle(page, content) {
  const custom = String(page?.customTitle || '').trim()
  if (custom) return custom.slice(0, 80)
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const cleaned = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/^>\s+/, '')
      .replace(/[`*_~]/g, '')
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned) return cleaned.slice(0, 60)
  }
  const now = new Date()
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now)
  const get = (t) => parts.find((p) => p.type === t)?.value || ''
  return `随手记 ${get('year')}-${get('month')}-${get('day')} ${get('hour')}${get('minute')}`
}

export async function scratchpadApi(session, op, payload = {}) {
  const res = await fetch('api/siling.scratchpad', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, op, ...payload }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '随手记服务不可用')
  return data
}

function postNativeQuickNote(payload) {
  try {
    const handler = window.webkit?.messageHandlers?.quickNote
    if (handler && typeof handler.postMessage === 'function') {
      handler.postMessage(payload)
      return true
    }
  } catch {
    // ignore outside native WKWebView
  }
  return false
}

const ScratchCodeEditor = React.forwardRef(function ScratchCodeEditor(
  {
    pageId,
    value,
    language,
    showLineNumbers,
    wordWrap,
    placeholderText,
    stateCache,
    callbacksRef,
    applyingRef,
    clipboardState,
    onTabActivated,
  },
  ref,
) {
  const hostRef = useRef(null)
  const viewRef = useRef(null)
  const mountedPageIdRef = useRef('')
  const latestPropsRef = useRef({ value, language, showLineNumbers, wordWrap, placeholderText, onTabActivated })
  latestPropsRef.current = { value, language, showLineNumbers, wordWrap, placeholderText, onTabActivated }

  const emitCursorFromView = useCallback(
    (view) => {
      if (!view) return
      const sel = view.state.selection.main
      const line = view.state.doc.lineAt(sel.head)
      callbacksRef.current?.onCursorChange?.({
        line: line.number,
        col: sel.head - line.from + 1,
        selected: Math.abs(sel.to - sel.from),
      })
    },
    [callbacksRef],
  )

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        viewRef.current?.focus()
      },
      focusEnd() {
        const view = viewRef.current
        if (!view) return
        const end = view.state.doc.length
        view.dispatch({ selection: { anchor: end } })
        view.focus()
      },
      getView() {
        return viewRef.current
      },
      getSelectedSingleLineText() {
        const view = viewRef.current
        if (!view) return ''
        const { from, to } = view.state.selection.main
        if (from === to) return ''
        const text = view.state.sliceDoc(from, to)
        if (!text || text.includes('\n') || text.includes('\r') || text.length > 200) return ''
        return text
      },
      getCursorPosition() {
        const view = viewRef.current
        if (!view) return { line: 1, col: 1, totalLines: 1, anchor: 0 }
        const sel = view.state.selection.main
        const line = view.state.doc.lineAt(sel.head)
        return {
          line: line.number,
          col: sel.head - line.from + 1,
          totalLines: view.state.doc.lines,
          anchor: sel.from,
        }
      },
      applySearch(query, opts) {
        return applySearchQueryToView(viewRef.current, query, opts)
      },
      clearSearch() {
        clearSearchInView(viewRef.current)
      },
      runSearch(kind, query) {
        return runSearchCommand(viewRef.current, kind, query)
      },
      getSearchStats(query) {
        const view = viewRef.current
        if (!view) return { total: 0, current: 0, valid: true, capped: false }
        return computeSearchStats(view.state, query)
      },
      goToLine(line, col = 1) {
        const view = viewRef.current
        if (!view) return null
        const res = applyGoToLine(view, line, col)
        view.focus()
        return res
      },
    }),
    [],
  )

  // Mount single EditorView once; swap EditorState cleanly on pageId change to preserve undo/scroll/folds per tab.
  useLayoutEffect(() => {
    const container = hostRef.current
    if (!container) return
    const init = latestPropsRef.current
    const initialState = createScratchEditorState(init.value || '', {
      language: init.language,
      showLineNumbers: init.showLineNumbers,
      wordWrap: init.wordWrap,
      placeholderText: init.placeholderText,
      clipboardState,
      callbacksRef,
      applyingRef,
    })
    const view = new EditorView({
      parent: container,
      state: initialState,
    })
    viewRef.current = view
    return () => {
      const activePid = mountedPageIdRef.current
      if (activePid && stateCache) {
        clearSearchInView(view)
        stateCache.save(activePid, view)
      }
      callbacksRef.current?.onComposingChange?.(false)
      view.destroy()
      if (viewRef.current === view) viewRef.current = null
      mountedPageIdRef.current = ''
    }
  }, [stateCache, callbacksRef, applyingRef, clipboardState])

  // Switch active tab state (restoring cached state/scroll/undo/folds when available)
  useLayoutEffect(() => {
    const view = viewRef.current
    if (!view || !pageId) return
    const prevPageId = mountedPageIdRef.current
    if (prevPageId && prevPageId !== pageId && stateCache) {
      clearSearchInView(view)
      stateCache.save(prevPageId, view)
    }

    const { value: nextValue, language: nextLang, showLineNumbers: nextGutter, wordWrap: nextWrap, placeholderText: nextPlaceholder } =
      latestPropsRef.current
    const cached = stateCache?.get(pageId)

    applyingRef.current = true
    try {
      if (cached?.state) {
        view.setState(cached.state)
        view.dispatch({
          effects: [
            langCompartment.reconfigure(languageExtension(nextLang)),
            indentCompartment.reconfigure(indentUnitForLanguage(nextLang)),
            gutterCompartment.reconfigure(createGutterExtensions(nextGutter)),
            wrapCompartment.reconfigure(createWrapExtension(nextWrap)),
          ],
        })
        if (view.state.sliceDoc() !== (nextValue || '')) {
          syncExternalContent(view, nextValue || '')
        }
      } else {
        const freshState = createScratchEditorState(nextValue || '', {
          language: nextLang,
          showLineNumbers: nextGutter,
          wordWrap: nextWrap,
          placeholderText: nextPlaceholder,
          clipboardState,
          callbacksRef,
          applyingRef,
        })
        view.setState(freshState)
      }
    } finally {
      applyingRef.current = false
    }

    mountedPageIdRef.current = pageId
    emitCursorFromView(view)
    latestPropsRef.current.onTabActivated?.(view)

    const targetScrollTop = cached ? cached.scrollTop : 0
    const targetScrollLeft = cached ? cached.scrollLeft : 0
    requestAnimationFrame(() => {
      if (viewRef.current !== view) return
      view.scrollDOM.scrollTop = targetScrollTop
      view.scrollDOM.scrollLeft = targetScrollLeft
      if (!document.activeElement || !document.activeElement.closest('.sp-find-bar, .sp-goto-bar, .sp-tab-rename, .sp-popover')) {
        view.focus()
      }
    })
  }, [pageId, stateCache, callbacksRef, applyingRef, clipboardState, emitCursorFromView])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: [
        langCompartment.reconfigure(languageExtension(language)),
        indentCompartment.reconfigure(indentUnitForLanguage(language)),
      ],
    })
  }, [language])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: gutterCompartment.reconfigure(createGutterExtensions(showLineNumbers)),
    })
  }, [showLineNumbers])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: wrapCompartment.reconfigure(createWrapExtension(wordWrap)),
    })
  }, [wordWrap])

  useEffect(() => {
    const view = viewRef.current
    if (!view || mountedPageIdRef.current !== pageId) return
    const nextDoc = value || ''
    if (nextDoc !== view.state.sliceDoc()) {
      applyingRef.current = true
      try {
        syncExternalContent(view, nextDoc)
      } finally {
        applyingRef.current = false
      }
    }
  }, [value, pageId, applyingRef])

  return <div ref={hostRef} className="sp-cm-host" />
})

const ScratchRichEditor = React.forwardRef(function ScratchRichEditor(
  { pageId, value, onChange, onSaveNow, onComposingChange },
  ref,
) {
  const hostRef = useRef(null)
  const crepeRef = useRef(null)
  const handlingRef = useRef(false)
  const composingLocalRef = useRef(false)
  const pendingSyncRef = useRef(false)
  const lastMdRef = useRef(value || '')
  const lineBreakRef = useRef((value || '').includes('\r\n') ? '\r\n' : '\n')
  const [crepeReady, setCrepeReady] = useState(false)
  const callbacksRef = useRef({ onChange, onSaveNow, onComposingChange })
  callbacksRef.current = { onChange, onSaveNow, onComposingChange }

  const flushPending = useCallback((instance) => {
    const inst = instance || crepeRef.current
    if (!inst || !pendingSyncRef.current) return
    pendingSyncRef.current = false
    try {
      inst.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx)
        const nextMd = serializeCrepeDoc(ctx, view.state.doc, lineBreakRef.current)
        if (nextMd !== lastMdRef.current) {
          lastMdRef.current = nextMd
          callbacksRef.current.onChange?.(nextMd)
        }
      })
    } catch {
      // ignore if already destroyed
    }
  }, [])

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        const editable = hostRef.current?.querySelector('.ProseMirror')
        if (editable instanceof HTMLElement) editable.focus()
      },
      focusEnd() {
        const editable = hostRef.current?.querySelector('.ProseMirror')
        if (editable instanceof HTMLElement) editable.focus()
      },
      flushPending() {
        flushPending()
      },
    }),
    [flushPending],
  )

  useEffect(() => {
    const container = hostRef.current
    if (!container) return
    let disposed = false
    let mounted = null
    setCrepeReady(false)
    const initialText = value || ''
    lineBreakRef.current = initialText.includes('\r\n') ? '\r\n' : '\n'
    lastMdRef.current = initialText
    pendingSyncRef.current = false
    composingLocalRef.current = false

    const builder = createSilingCrepeBuilder({
      root: container,
      defaultValue: initialText,
      placeholderText: '输入 / 插入块，或直接开始记录 Markdown…',
      placeholderMode: 'block',
      ariaLabel: '随手记富文本编辑器',
      enableImageBlock: true,
    })

    const integrationPlugin = $prose((ctx) => {
      let pointerDownPos = null
      return new Plugin({
        key: scratchCrepePluginKey,
        view: () => ({
          update(view, prevState) {
            if (disposed) return
            if (!view.state.doc.eq(prevState.doc) && !handlingRef.current) {
              if (composingLocalRef.current) {
                pendingSyncRef.current = true
              } else {
                pendingSyncRef.current = false
                const nextMd = serializeCrepeDoc(ctx, view.state.doc, lineBreakRef.current)
                if (nextMd !== lastMdRef.current) {
                  lastMdRef.current = nextMd
                  callbacksRef.current.onChange?.(nextMd)
                }
              }
            }
          },
        }),
        props: {
          handleTextInput(view, _from, _to, text) {
            return handleMultiCharPrefix(view, ctx, text)
          },
          handleKeyDown(view, event) {
            return handleCrepeSharedKeyDown(view, ctx, event, {
              onSave: () => {
                flushPending(mounted)
                callbacksRef.current.onSaveNow?.()
              },
              onFormatLink: () => formatCrepe(mounted, 'link'),
            })
          },
          handleDOMEvents: {
            compositionstart() {
              composingLocalRef.current = true
              callbacksRef.current.onComposingChange?.(true)
              return false
            },
            compositionend() {
              composingLocalRef.current = false
              callbacksRef.current.onComposingChange?.(false)
              flushPending(mounted)
              return false
            },
            blur() {
              flushPending(mounted)
              callbacksRef.current.onSaveNow?.()
              return false
            },
            pointerdown(_view, event) {
              pointerDownPos = { x: event.clientX, y: event.clientY }
              return false
            },
            click(_view, event) {
              if (event.altKey || event.button !== 0) return false
              if (!(event.metaKey || event.ctrlKey)) return false
              const target = event.target instanceof Element ? event.target : null
              const anchor = target?.closest('a[href]')
              if (!anchor) return false
              if (
                pointerDownPos &&
                Math.hypot(event.clientX - pointerDownPos.x, event.clientY - pointerDownPos.y) > 5
              ) {
                return false
              }
              const href = anchor.getAttribute('href') || ''
              if (/^https?:\/\//i.test(href)) {
                event.preventDefault()
                event.stopPropagation()
                window.open(href, '_blank', 'noopener,noreferrer')
                return true
              }
              return false
            },
          },
        },
      })
    })

    builder.editor.use(integrationPlugin)

    const ready = builder.create().then(() => {
      if (disposed) return builder.destroy()
      mounted = builder
      crepeRef.current = builder
      setCrepeReady(true)
      requestAnimationFrame(() => {
        if (disposed) return
        const editable = container.querySelector('.ProseMirror')
        if (editable instanceof HTMLElement) editable.focus()
      })
    })

    return () => {
      disposed = true
      flushPending(mounted)
      composingLocalRef.current = false
      callbacksRef.current.onComposingChange?.(false)
      callbacksRef.current.onSaveNow?.()
      crepeRef.current = null
      setCrepeReady(false)
      void ready.then(() => {
        if (mounted) return mounted.destroy().catch(() => {})
      })
    }
  }, [pageId, flushPending])

  useEffect(() => {
    if (!crepeReady || !crepeRef.current || composingLocalRef.current) return
    const nextDoc = value || ''
    if (nextDoc !== lastMdRef.current) {
      handlingRef.current = true
      try {
        lastMdRef.current = nextDoc
        applyCrepeReplaceAll(crepeRef.current, nextDoc, { addToHistory: false })
      } catch {
        // ignore transient sync error
      } finally {
        handlingRef.current = false
      }
    }
  }, [value, crepeReady])

  return <div ref={hostRef} className="sp-rich-host jr-source" data-editor-mode="crepe" />
})

export function ScratchpadView({
  binding,
  compact = false,
  onOpenNotes,
  onOpenJournal,
  onCountChange,
}) {
  const sessionId = useMemo(() => {
    if (binding) return binding
    try {
      let id = sessionStorage.getItem('siling.browse')
      if (!id) {
        id = 'browse-' + safeRandomId()
        sessionStorage.setItem('siling.browse', id)
      }
      return id
    } catch {
      return 'browse-' + safeRandomId()
    }
  }, [binding])

  const clientIdRef = useRef(`sp-client-${safeRandomId().slice(0, 12)}`)
  const editorRef = useRef(null)
  const rootRef = useRef(null)
  const renameInputRef = useRef(null)
  const findInputRef = useRef(null)
  const replaceInputRef = useRef(null)
  const gotoInputRef = useRef(null)
  const renameImeRef = useRef(null)
  const findImeRef = useRef(null)
  const replaceImeRef = useRef(null)
  const gotoImeRef = useRef(null)
  if (!renameImeRef.current) renameImeRef.current = createImeCompositionTracker()
  if (!findImeRef.current) findImeRef.current = createImeCompositionTracker()
  if (!replaceImeRef.current) replaceImeRef.current = createImeCompositionTracker()
  if (!gotoImeRef.current) gotoImeRef.current = createImeCompositionTracker()

  // Stable editor bridge & per-tab EditorState cache owned by ScratchpadView
  const tabStateCacheRef = useRef(null)
  if (!tabStateCacheRef.current) tabStateCacheRef.current = new ScratchTabStateCache(32)
  const cmCallbacksRef = useRef({})
  const cmApplyingRef = useRef(false)
  const cmClipboardStateRef = useRef({ lastWholeLine: '' })

  const [pages, setPages] = useState([])
  const [closed, setClosed] = useState([])
  const [languages, setLanguages] = useState(DEFAULT_LANGUAGES)
  const [activeId, setActiveId] = useState('')
  const [content, setContent] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [saveState, setSaveState] = useState('saved') // 'saved' | 'dirty' | 'saving' | 'error'
  const [cursorInfo, setCursorInfo] = useState({ line: 1, col: 1, selected: 0 })
  const [showLineNumbers, setShowLineNumbers] = useState(() => {
    try {
      return localStorage.getItem('siling.scratchpad.lineNumbers') !== '0'
    } catch {
      return true
    }
  })
  const [wordWrap, setWordWrap] = useState(() => {
    try {
      return localStorage.getItem('siling.scratchpad.wordWrap') !== '0'
    } catch {
      return true
    }
  })

  // Find & Replace floating bar state (P0.3)
  const [findOpen, setFindOpen] = useState(false)
  const [findShowReplace, setFindShowReplace] = useState(false)
  const [findText, setFindText] = useState('')
  const [replaceText, setReplaceText] = useState('')
  const [findCaseSensitive, setFindCaseSensitive] = useState(false)
  const [findWholeWord, setFindWholeWord] = useState(false)
  const [findRegexp, setFindRegexp] = useState(false)
  const [findStats, setFindStats] = useState({ total: 0, current: 0, valid: true, capped: false })
  const findAnchorRef = useRef(0)

  // Go to Line floating dialog state (P0.3)
  const [gotoOpen, setGotoOpen] = useState(false)
  const [gotoDraft, setGotoDraft] = useState('')

  const [renamingId, setRenamingId] = useState('')
  const [renameDraft, setRenameDraft] = useState('')
  const [trashOpen, setTrashOpen] = useState(false)
  const [promoteOpen, setPromoteOpen] = useState(false)
  const [promoteTarget, setPromoteTarget] = useState('notes')
  const [promoteGroup, setPromoteGroup] = useState('专题笔记')
  const [promoteTitle, setPromoteTitle] = useState('')
  const [promoteCloseAfter, setPromoteCloseAfter] = useState(true)
  const [promoting, setPromoting] = useState(false)
  const [copiedFlash, setCopiedFlash] = useState(false)
  const [toast, setToast] = useState(null) // { text, target?, docId? }

  const activeIdRef = useRef('')
  const contentRef = useRef('')
  const dirtyRef = useRef(false)
  const composingRef = useRef(false)
  const saveTimerRef = useRef(null)
  const saveSeqRef = useRef(0)
  const toastTimerRef = useRef(null)
  const bcRef = useRef(null)

  activeIdRef.current = activeId
  contentRef.current = content

  const activePage = useMemo(() => pages.find((p) => p.id === activeId) || null, [pages, activeId])
  const activeLanguage = activePage?.language || 'markdown'
  const activeMode = activeLanguage === 'markdown' ? activePage?.mode || 'source' : 'source'
  const isSourceMode = activeMode === 'source'

  const currentSearchQuery = useMemo(
    () =>
      buildSearchQuery({
        search: findText,
        replace: replaceText,
        caseSensitive: findCaseSensitive,
        wholeWord: findWholeWord,
        regexp: findRegexp,
      }),
    [findText, replaceText, findCaseSensitive, findWholeWord, findRegexp],
  )
  const searchStateRef = useRef({ findOpen, query: currentSearchQuery })
  searchStateRef.current = { findOpen, query: currentSearchQuery }

  const showToast = useCallback((text, extra = {}) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    setToast({ text, ...extra })
    toastTimerRef.current = setTimeout(() => setToast(null), extra.docId ? 5200 : 2200)
  }, [])

  const toggleLineNumbers = useCallback(() => {
    setShowLineNumbers((v) => {
      const next = !v
      try {
        localStorage.setItem('siling.scratchpad.lineNumbers', next ? '1' : '0')
      } catch {
        // ignore
      }
      return next
    })
  }, [])

  const toggleWordWrap = useCallback(() => {
    setWordWrap((v) => {
      const next = !v
      try {
        localStorage.setItem('siling.scratchpad.wordWrap', next ? '1' : '0')
      } catch {
        // ignore
      }
      return next
    })
  }, [])

  const closeFindBar = useCallback((refocusEditor = true) => {
    setFindOpen(false)
    editorRef.current?.clearSearch?.()
    if (refocusEditor) {
      requestAnimationFrame(() => editorRef.current?.focus?.())
    }
  }, [])

  const openFindBar = useCallback((withReplace = false) => {
    if (!isSourceMode) return
    setGotoOpen(false)
    setTrashOpen(false)
    setPromoteOpen(false)
    const selectedText = editorRef.current?.getSelectedSingleLineText?.() || ''
    const pos = editorRef.current?.getCursorPosition?.()
    findAnchorRef.current = pos?.anchor ?? 0
    if (selectedText) {
      setFindText(selectedText)
    }
    setFindOpen(true)
    if (withReplace) setFindShowReplace(true)
    requestAnimationFrame(() => {
      const targetInput = withReplace && selectedText ? replaceInputRef.current : findInputRef.current
      if (targetInput) {
        targetInput.focus()
        targetInput.select()
      }
    })
  }, [isSourceMode])

  const handleFindStep = useCallback(
    (direction) => {
      if (!isSourceMode) return
      const q = searchStateRef.current.query
      if (!q?.search) {
        openFindBar(false)
        return
      }
      setFindOpen(true)
      const stats = editorRef.current?.runSearch?.(direction === 'prev' ? 'prev' : 'next', q)
      if (stats) setFindStats(stats)
    },
    [isSourceMode, openFindBar],
  )

  const handleReplaceAction = useCallback((kind) => {
    const q = searchStateRef.current.query
    if (!q?.search || !q.valid) return
    const stats = editorRef.current?.runSearch?.(kind, q)
    if (stats) {
      setFindStats(stats)
      if (stats.total === 0) {
        requestAnimationFrame(() => (replaceInputRef.current || findInputRef.current)?.focus())
      }
    }
  }, [])

  const openGoToLine = useCallback(() => {
    if (!isSourceMode) return
    setTrashOpen(false)
    setPromoteOpen(false)
    setGotoDraft('')
    setGotoOpen(true)
    requestAnimationFrame(() => {
      gotoInputRef.current?.focus()
    })
  }, [isSourceMode])

  const closeGoToLine = useCallback((refocusEditor = true) => {
    setGotoOpen(false)
    setGotoDraft('')
    if (refocusEditor) {
      requestAnimationFrame(() => editorRef.current?.focus?.())
    }
  }, [])

  const broadcastSync = useCallback((action, entityId = '') => {
    try {
      bcRef.current?.postMessage({
        type: 'scratchpad-updated',
        clientId: clientIdRef.current,
        action,
        entityId,
      })
    } catch {
      // ignore
    }
  }, [])

  const applySnapshot = useCallback(
    (snap, { preserveLocalContent = false } = {}) => {
      if (!snap) return
      const nextPages = Array.isArray(snap.pages) ? snap.pages : []
      const nextClosed = Array.isArray(snap.closed) ? snap.closed : []
      setPages(nextPages)
      setClosed(nextClosed)
      if (Array.isArray(snap.languages) && snap.languages.length) {
        setLanguages(snap.languages)
      }
      const nextActiveId = snap.activeId || nextPages[0]?.id || ''
      const samePage = nextActiveId === activeIdRef.current
      if (!preserveLocalContent || !samePage || !dirtyRef.current) {
        setActiveId(nextActiveId)
        if (snap.activePage && snap.activePage.id === nextActiveId) {
          setContent(snap.activePage.content ?? '')
          dirtyRef.current = false
          setSaveState('saved')
        }
      }
      onCountChange?.(nextPages.filter((p) => p.hasContent).length)
    },
    [onCountChange],
  )

  const loadSnapshot = useCallback(
    async ({ preferredId = '', silent = false, preserveLocalContent = false } = {}) => {
      if (!silent) setLoading(true)
      try {
        const snap = await scratchpadApi(sessionId, 'view', preferredId ? { id: preferredId } : {})
        applySnapshot(snap, { preserveLocalContent })
        setError('')
      } catch (e) {
        if (!silent) setError(e.message || '读取随手记失败')
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [sessionId, applySnapshot],
  )

  const flushSave = useCallback(
    async (override = {}) => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      editorRef.current?.flushPending?.()
      const targetId = override.id || activeIdRef.current
      if (!targetId) return
      const hasMetaPatch =
        override.language !== undefined ||
        override.mode !== undefined ||
        override.customTitle !== undefined ||
        override.pinned !== undefined
      if (!dirtyRef.current && !hasMetaPatch && override.content === undefined) return
      const textToSave = override.content !== undefined ? override.content : contentRef.current
      const seq = ++saveSeqRef.current
      setSaveState('saving')
      try {
        const res = await scratchpadApi(sessionId, 'save', {
          id: targetId,
          content: textToSave,
          clientId: clientIdRef.current,
          ...(override.language !== undefined ? { language: override.language } : {}),
          ...(override.mode !== undefined ? { mode: override.mode } : {}),
          ...(override.customTitle !== undefined ? { customTitle: override.customTitle } : {}),
          ...(override.pinned !== undefined ? { pinned: override.pinned } : {}),
        })
        if (seq === saveSeqRef.current && targetId === activeIdRef.current) {
          dirtyRef.current = false
          setSaveState('saved')
        }
        if (res.state) {
          setPages(res.state.pages || [])
          setClosed(res.state.closed || [])
          onCountChange?.((res.state.pages || []).filter((p) => p.hasContent).length)
        }
        broadcastSync('save', targetId)
      } catch (e) {
        if (seq === saveSeqRef.current) {
          setSaveState('error')
          setError(e.message || '自动保存失败')
        }
      }
    },
    [sessionId, onCountChange, broadcastSync],
  )

  const handleContentChange = useCallback(
    (nextText) => {
      contentRef.current = nextText
      setContent(nextText)
      dirtyRef.current = true
      setSaveState('dirty')
      const curId = activeIdRef.current
      setPages((prev) =>
        prev.map((p) =>
          p.id === curId
            ? { ...p, hasContent: nextText.trim().length > 0, charCount: nextText.length }
            : p,
        ),
      )
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
      saveTimerRef.current = setTimeout(() => {
        if (!composingRef.current) void flushSave()
      }, 320)
    },
    [flushSave],
  )

  const handleComposingChange = useCallback(
    (composing) => {
      composingRef.current = composing
      if (!composing && dirtyRef.current) {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
        saveTimerRef.current = setTimeout(() => void flushSave(), 260)
      }
    },
    [flushSave],
  )

  // Keep CodeMirror callback bridge synchronized with latest React handlers
  cmCallbacksRef.current = {
    onChange: handleContentChange,
    onSaveNow: () => void flushSave(),
    onCursorChange: setCursorInfo,
    onComposingChange: handleComposingChange,
    onOpenFind: (_view, withReplace) => openFindBar(Boolean(withReplace)),
    onFindStep: (_view, dir) => handleFindStep(dir),
    onOpenGoToLine: () => openGoToLine(),
    onToggleWordWrap: () => toggleWordWrap(),
    onViewUpdate: (view) => {
      if (searchStateRef.current.findOpen && searchStateRef.current.query?.search) {
        setFindStats(computeSearchStats(view.state, searchStateRef.current.query))
      }
    },
  }

  // Sync Find query to CodeMirror whenever query/options change while Find bar is open
  useEffect(() => {
    if (!findOpen || !isSourceMode) return
    const stats = editorRef.current?.applySearch?.(currentSearchQuery, {
      jumpFromAnchor: findText ? findAnchorRef.current : null,
    })
    if (stats) setFindStats(stats)
  }, [findOpen, isSourceMode, currentSearchQuery, findText])

  // Close Source-only overlays when leaving Source mode
  useEffect(() => {
    if (!isSourceMode) {
      setFindOpen(false)
      setGotoOpen(false)
    }
  }, [isSourceMode])

  const handleTabActivated = useCallback((view) => {
    if (searchStateRef.current.findOpen && searchStateRef.current.query?.search) {
      const stats = applySearchQueryToView(view, searchStateRef.current.query)
      setFindStats(stats)
    }
  }, [])

  const handleSelectTab = useCallback(
    async (id) => {
      if (!id || id === activeIdRef.current) {
        editorRef.current?.focus()
        return
      }
      await flushSave()
      try {
        const res = await scratchpadApi(sessionId, 'activate', {
          id,
          clientId: clientIdRef.current,
        })
        applySnapshot(res.state)
        broadcastSync('activate', id)
      } catch (e) {
        setError(e.message || '切换临时页失败')
      }
    },
    [sessionId, flushSave, applySnapshot, broadcastSync],
  )

  const handleCreateTab = useCallback(async () => {
    await flushSave()
    try {
      const res = await scratchpadApi(sessionId, 'create', {
        language: 'markdown',
        mode: 'source',
        clientId: clientIdRef.current,
      })
      applySnapshot(res.state)
      broadcastSync('create', res.page?.id || '')
      setPromoteOpen(false)
      setTrashOpen(false)
      setGotoOpen(false)
      requestAnimationFrame(() => editorRef.current?.focus())
    } catch (e) {
      setError(e.message || '新建临时页失败')
    }
  }, [sessionId, flushSave, applySnapshot, broadcastSync])

  const handleCloseTab = useCallback(
    async (id, event) => {
      event?.stopPropagation?.()
      if (!id) return
      if (id === activeIdRef.current) {
        await flushSave()
      }
      tabStateCacheRef.current?.delete(id)
      try {
        const res = await scratchpadApi(sessionId, 'close', {
          id,
          clientId: clientIdRef.current,
        })
        applySnapshot(res.state)
        broadcastSync('close', id)
        if (res.closedItem) {
          showToast(`已关闭「${res.closedItem.title}」，可按 ⌘⇧T 恢复`)
        }
        requestAnimationFrame(() => editorRef.current?.focus())
      } catch (e) {
        setError(e.message || '关闭临时页失败')
      }
    },
    [sessionId, flushSave, applySnapshot, broadcastSync, showToast],
  )

  const handleRestoreClosed = useCallback(
    async (closedId = '') => {
      await flushSave()
      try {
        const res = await scratchpadApi(sessionId, 'restore', {
          id: closedId,
          clientId: clientIdRef.current,
        })
        applySnapshot(res.state)
        broadcastSync('restore', res.page?.id || '')
        setTrashOpen(false)
        showToast(`已恢复「${res.page?.title || '临时页'}」`)
        requestAnimationFrame(() => editorRef.current?.focus())
      } catch (e) {
        if (closedId) setError(e.message || '恢复失败')
      }
    },
    [sessionId, flushSave, applySnapshot, broadcastSync, showToast],
  )

  const handlePurgeClosed = useCallback(
    async (closedId = '') => {
      try {
        const res = await scratchpadApi(sessionId, 'purgeClosed', {
          id: closedId,
          clientId: clientIdRef.current,
        })
        if (res.state) {
          setClosed(res.state.closed || [])
        }
        broadcastSync('purgeClosed', closedId)
      } catch (e) {
        setError(e.message || '清理失败')
      }
    },
    [sessionId, broadcastSync],
  )

  const beginRename = useCallback((page) => {
    setRenamingId(page.id)
    setRenameDraft(page.customTitle || page.title || '')
    requestAnimationFrame(() => {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    })
  }, [])

  const commitRename = useCallback(async () => {
    const id = renamingId
    if (!id) return
    const nextTitle = renameDraft.trim()
    setRenamingId('')
    try {
      const res = await scratchpadApi(sessionId, 'rename', {
        id,
        title: nextTitle,
        clientId: clientIdRef.current,
      })
      if (res.state) {
        setPages(res.state.pages || [])
      }
      broadcastSync('rename', id)
      requestAnimationFrame(() => editorRef.current?.focus())
    } catch (e) {
      setError(e.message || '重命名失败')
    }
  }, [renamingId, renameDraft, sessionId, broadcastSync])

  const handleChangeLanguage = useCallback(
    async (nextLang) => {
      const id = activeIdRef.current
      if (!id) return
      const nextMode = nextLang === 'markdown' ? activeMode : 'source'
      setPages((prev) =>
        prev.map((p) => (p.id === id ? { ...p, language: nextLang, mode: nextMode } : p)),
      )
      await flushSave({ id, language: nextLang, mode: nextMode })
      requestAnimationFrame(() => editorRef.current?.focus())
    },
    [activeMode, flushSave],
  )

  const handleChangeMode = useCallback(
    async (nextMode) => {
      const id = activeIdRef.current
      if (!id || activeLanguage !== 'markdown') return
      await flushSave()
      setPages((prev) => prev.map((p) => (p.id === id ? { ...p, mode: nextMode } : p)))
      await flushSave({ id, mode: nextMode })
      if (nextMode !== 'preview') {
        requestAnimationFrame(() => editorRef.current?.focus())
      }
    },
    [activeLanguage, flushSave],
  )

  const handleCopyAll = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(contentRef.current || '')
      setCopiedFlash(true)
      setTimeout(() => setCopiedFlash(false), 1500)
    } catch {
      showToast('复制失败，请手动 ⌘A ⌘C')
    }
  }, [showToast])

  const openPromoteDialog = useCallback(() => {
    if (!contentRef.current.trim()) {
      showToast('当前页面为空，写点内容再转存吧')
      return
    }
    setPromoteTitle(suggestLocalTitle(activePage, contentRef.current))
    setPromoteOpen((v) => !v)
    setTrashOpen(false)
    setGotoOpen(false)
  }, [activePage, showToast])

  const handlePromoteSubmit = useCallback(
    async (event) => {
      event?.preventDefault?.()
      const id = activeIdRef.current
      if (!id || promoting) return
      setPromoting(true)
      try {
        await flushSave()
        const res = await scratchpadApi(sessionId, 'promote', {
          id,
          content: contentRef.current,
          target: promoteTarget,
          group: promoteGroup,
          title: promoteTitle.trim(),
          closeAfter: promoteCloseAfter,
          clientId: clientIdRef.current,
        })
        setPromoteOpen(false)
        if (promoteCloseAfter) tabStateCacheRef.current?.delete(id)
        if (res.state) {
          applySnapshot(res.state)
        }
        broadcastSync('promote', id)
        const targetLabel = res.target === 'journal' ? '具身日志' : '普通笔记'
        showToast(`已转存至${targetLabel}「${res.doc?.title || promoteTitle}」`, {
          target: res.target,
          docId: res.doc?.id || '',
        })
      } catch (e) {
        setError(e.message || '转存笔记失败')
      } finally {
        setPromoting(false)
      }
    },
    [
      promoting,
      flushSave,
      sessionId,
      promoteTarget,
      promoteGroup,
      promoteTitle,
      promoteCloseAfter,
      applySnapshot,
      broadcastSync,
      showToast,
    ],
  )

  const openPromotedNote = useCallback(
    (target, docId) => {
      setToast(null)
      if (compact) {
        const sent = postNativeQuickNote({ action: 'openNote', target, docId })
        if (!sent) {
          window.open(
            `${window.location.origin}/#section=${target === 'journal' ? 'journal' : 'notes'}`,
            '_blank',
            'noopener,noreferrer',
          )
        }
        return
      }
      if (target === 'journal') onOpenJournal?.(docId)
      else onOpenNotes?.(docId)
    },
    [compact, onOpenJournal, onOpenNotes],
  )

  const handleOpenInLibrary = useCallback(() => {
    void flushSave()
    const sent = postNativeQuickNote({
      action: 'openInLibrary',
      pageId: activeIdRef.current || '',
    })
    if (!sent) {
      window.open(`${window.location.origin}/#section=scratchpad`, '_blank', 'noopener,noreferrer')
    }
  }, [flushSave])

  const handleClosePopup = useCallback(() => {
    void flushSave()
    postNativeQuickNote({ action: 'close' })
  }, [flushSave])

  // Initial load + BroadcastChannel + SSE workspace update live sync
  useEffect(() => {
    let initialPageId = ''
    try {
      const pending = sessionStorage.getItem('siling.scratchpad.pendingPageId')
      if (pending) {
        sessionStorage.removeItem('siling.scratchpad.pendingPageId')
        initialPageId = pending
      }
    } catch {
      // ignore
    }
    void loadSnapshot({ preferredId: initialPageId })

    let bc = null
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        bc = new BroadcastChannel('siling-scratchpad-sync')
        bcRef.current = bc
        bc.onmessage = (ev) => {
          const msg = ev?.data
          if (!msg || msg.clientId === clientIdRef.current) return
          void loadSnapshot({ silent: true, preserveLocalContent: true })
        }
      } catch {
        bc = null
      }
    }

    const unsub = subscribeWorkspaceUpdates((detail) => {
      if (detail?.workspace !== 'library' || detail?.module !== 'scratchpad') return
      if (detail.clientId && detail.clientId === clientIdRef.current) return
      void loadSnapshot({ silent: true, preserveLocalContent: true })
    })

    const onWindowFocus = () => {
      if (!dirtyRef.current) {
        void loadSnapshot({ silent: true, preserveLocalContent: true })
      }
    }
    const onVisibility = () => {
      if (document.hidden) void flushSave()
    }
    const onBeforeUnload = () => {
      void flushSave()
    }
    const onNativeFocus = (ev) => {
      const wantNew = Boolean(ev?.detail?.createNew)
      const targetId = typeof ev?.detail?.pageId === 'string' ? ev.detail.pageId : ''
      if (wantNew) {
        void handleCreateTab()
        return
      }
      if (!dirtyRef.current) {
        void loadSnapshot({ preferredId: targetId, silent: true, preserveLocalContent: false }).then(() => {
          requestAnimationFrame(() => editorRef.current?.focus())
        })
      } else {
        requestAnimationFrame(() => editorRef.current?.focus())
      }
    }

    window.addEventListener('focus', onWindowFocus)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('beforeunload', onBeforeUnload)
    window.addEventListener('siling:scratchpad-focus', onNativeFocus)
    if (compact) {
      window.__silingScratchpadReady = true
    }

    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
      if (bc) {
        try {
          bc.close()
        } catch {
          // ignore
        }
        bcRef.current = null
      }
      unsub?.()
      window.removeEventListener('focus', onWindowFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('beforeunload', onBeforeUnload)
      window.removeEventListener('siling:scratchpad-focus', onNativeFocus)
      if (compact) {
        window.__silingScratchpadReady = false
      }
    }
  }, [compact, loadSnapshot, flushSave, handleCreateTab])

  // Keyboard shortcuts (⌘N, ⌘⇧T, ⌘1..9, ⌘F, ⌘⌥F, ⌘G/⌘⇧G, ⌃G, ⌥Z, Esc)
  useEffect(() => {
    const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)

    function onKeyDown(e) {
      if (e.isComposing || composingRef.current) return
      const inside = compact || (rootRef.current && rootRef.current.contains(document.activeElement))

      if (e.key === 'Escape') {
        if (gotoOpen) {
          e.preventDefault()
          closeGoToLine(true)
          return
        }
        if (findOpen) {
          e.preventDefault()
          closeFindBar(true)
          return
        }
        if (renamingId) {
          e.preventDefault()
          setRenamingId('')
          return
        }
        if (promoteOpen) {
          e.preventDefault()
          setPromoteOpen(false)
          return
        }
        if (trashOpen) {
          e.preventDefault()
          setTrashOpen(false)
          return
        }
        if (compact) {
          e.preventDefault()
          handleClosePopup()
          return
        }
        return
      }

      if (!inside || e.defaultPrevented) return

      const mod = isMac ? e.metaKey : e.ctrlKey
      const code = e.code || ''
      const lower = e.key.toLowerCase()

      // ⌃G (Go to Line) — Ctrl+G on both macOS and Win/Linux
      if (isSourceMode && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (code === 'KeyG' || lower === 'g')) {
        e.preventDefault()
        openGoToLine()
        return
      }

      // ⌥Z (Toggle Word Wrap) — check e.code because macOS Option+Z yields 'Ω'
      if (isSourceMode && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && (code === 'KeyZ' || lower === 'z')) {
        e.preventDefault()
        toggleWordWrap()
        return
      }

      // F3 / Shift+F3 (Find Next / Prev)
      if (isSourceMode && e.key === 'F3' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        handleFindStep(e.shiftKey ? 'prev' : 'next')
        return
      }

      if (!mod) return

      // ⌘F (Find) & ⌘⌥F / Ctrl+H (Find & Replace)
      if (isSourceMode && (code === 'KeyF' || lower === 'f') && !e.shiftKey) {
        e.preventDefault()
        openFindBar(Boolean(e.altKey))
        return
      }
      if (isSourceMode && !isMac && (code === 'KeyH' || lower === 'h') && !e.shiftKey && !e.altKey) {
        e.preventDefault()
        openFindBar(true)
        return
      }

      // ⌘G / ⌘⇧G (Find Next / Prev on macOS)
      if (isSourceMode && isMac && (code === 'KeyG' || lower === 'g') && !e.altKey) {
        e.preventDefault()
        handleFindStep(e.shiftKey ? 'prev' : 'next')
        return
      }

      if ((code === 'KeyN' || lower === 'n') && !e.shiftKey && !e.altKey) {
        e.preventDefault()
        void handleCreateTab()
        return
      }
      if ((code === 'KeyT' || lower === 't') && e.shiftKey && !e.altKey) {
        e.preventDefault()
        void handleRestoreClosed()
        return
      }
      if (compact && (code === 'KeyW' || lower === 'w') && !e.shiftKey && !e.altKey) {
        e.preventDefault()
        if (activeIdRef.current) void handleCloseTab(activeIdRef.current)
        return
      }
      if (!e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
        const idx = Number(e.key) - 1
        if (pages[idx]) {
          e.preventDefault()
          void handleSelectTab(pages[idx].id)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    compact,
    isSourceMode,
    gotoOpen,
    findOpen,
    renamingId,
    promoteOpen,
    trashOpen,
    pages,
    openFindBar,
    closeFindBar,
    handleFindStep,
    openGoToLine,
    closeGoToLine,
    toggleWordWrap,
    handleCreateTab,
    handleRestoreClosed,
    handleCloseTab,
    handleSelectTab,
    handleClosePopup,
  ])

  const lineCount = useMemo(() => (content ? content.split('\n').length : 1), [content])
  const charCount = content.length
  const langShort = useMemo(
    () => new Map(languages.map((l) => [l.id, l.short])),
    [languages],
  )

  const gotoPreview = useMemo(
    () => parseGoToLineInput(gotoDraft, cursorInfo.line, lineCount),
    [gotoDraft, cursorInfo.line, lineCount],
  )

  const handleGoToSubmit = useCallback(
    (event) => {
      event?.preventDefault?.()
      if (!gotoPreview.valid) return
      editorRef.current?.goToLine?.(gotoPreview.line, gotoPreview.col)
      closeGoToLine(true)
    },
    [gotoPreview, closeGoToLine],
  )

  const matchCounterText = useMemo(() => {
    if (!findText) return ''
    if (!findStats.valid) return '正则无效'
    if (findStats.total === 0) return '无结果'
    const totalLabel = findStats.capped ? `${findStats.total}+` : String(findStats.total)
    return findStats.current > 0 ? `${findStats.current} / ${totalLabel}` : `0 / ${totalLabel}`
  }, [findText, findStats])

  return (
    <section
      ref={rootRef}
      className={'sp-shell' + (compact ? ' is-compact' : '')}
      aria-label="随手记"
      data-scratchpad-root="true"
    >
      <header className="sp-tabbar">
        <div className="sp-tabs-scroll" role="tablist" aria-label="随手记标签页">
          {pages.map((page) => {
            const isActive = page.id === activeId
            const isRenaming = renamingId === page.id
            const badge = page.language && page.language !== 'markdown' ? langShort.get(page.language) : ''
            return (
              <div
                key={page.id}
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                className={'sp-tab' + (isActive ? ' is-active' : '') + (page.hasContent ? ' has-content' : '')}
                title={page.preview ? `${page.title}\n${page.preview}` : `${page.title}（双击可重命名）`}
                onClick={() => void handleSelectTab(page.id)}
                onDoubleClick={() => beginRename(page)}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault()
                    void handleCloseTab(page.id, e)
                  }
                }}
              >
                {badge ? (
                  <span className="sp-tab-lang">{badge}</span>
                ) : (
                  <span className="sp-tab-icon" aria-hidden="true">
                    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3.5 2.5h6l3 3v8h-9z" />
                      <path d="M9.5 2.5v3h3" />
                    </svg>
                  </span>
                )}
                {isRenaming ? (
                  <input
                    ref={renameInputRef}
                    className="sp-tab-rename"
                    value={renameDraft}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onCompositionStart={renameImeRef.current.onCompositionStart}
                    onCompositionEnd={renameImeRef.current.onCompositionEnd}
                    onBlur={() => void commitRename()}
                    onKeyDown={(e) => {
                      if (renameImeRef.current.isComposing(e)) return
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        void commitRename()
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        setRenamingId('')
                      }
                    }}
                  />
                ) : (
                  <span className="sp-tab-title">{page.title}</span>
                )}
                <button
                  type="button"
                  className="sp-tab-close"
                  aria-label={`关闭 ${page.title}`}
                  title="关闭标签页（非空内容会自动进入最近关闭）"
                  onClick={(e) => void handleCloseTab(page.id, e)}
                >
                  <span className="sp-tab-dot" aria-hidden="true" />
                  <span className="sp-tab-x" aria-hidden="true">×</span>
                </button>
              </div>
            )
          })}
          <button
            type="button"
            className="sp-tab-add"
            aria-label="新建临时页"
            title="新建临时页 (⌘N)"
            onClick={() => void handleCreateTab()}
          >
            +
          </button>
        </div>

        <div className="sp-tabbar-actions">
          {isSourceMode && (
            <button
              type="button"
              className={'sp-icon-btn' + (findOpen ? ' is-active' : '')}
              aria-label="查找与替换"
              title="查找与替换 (⌘F / ⌘⌥F)"
              onClick={() => (findOpen ? closeFindBar(true) : openFindBar(false))}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="7" cy="7" r="4.3" />
                <path d="M10.4 10.4l3.1 3.1" />
              </svg>
            </button>
          )}
          <button
            type="button"
            className={'sp-icon-btn' + (trashOpen ? ' is-active' : '')}
            aria-label="最近关闭的临时页"
            title={`最近关闭的临时页（⌘⇧T 快速恢复${closed.length ? ` · ${closed.length} 条` : ''}）`}
            onClick={() => {
              setTrashOpen((v) => !v)
              setPromoteOpen(false)
              setGotoOpen(false)
            }}
          >
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2.5 8a5.5 5.5 0 1 0 1.4-3.7L2.5 5.7" />
              <path d="M2.5 2.8v2.9h2.9" />
              <path d="M8 5.2V8l2 1.2" />
            </svg>
            {closed.length > 0 && <span className="sp-badge">{closed.length}</span>}
          </button>
          {compact && (
            <>
              <button
                type="button"
                className="sp-icon-btn"
                aria-label="在 Library 工作区打开"
                title="在 Siling Library 工作区打开随手记"
                onClick={handleOpenInLibrary}
              >
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9.5 2.5h4v4" />
                  <path d="M7 9l6.5-6.5" />
                  <path d="M12.5 9.5v4h-10v-10h4" />
                </svg>
              </button>
              <button
                type="button"
                className="sp-icon-btn"
                aria-label="隐藏随手记浮窗"
                title="隐藏随手记浮窗 (Esc / ⌥N)"
                onClick={handleClosePopup}
              >
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                  <path d="M4 4l8 8M12 4l-8 8" />
                </svg>
              </button>
            </>
          )}
        </div>
      </header>

      {error && (
        <div className="sp-banner-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')}>关闭</button>
        </div>
      )}

      <div className="sp-stage">
        {loading && !activePage ? (
          <div className="sp-loading" role="status">正在加载随手记…</div>
        ) : activeMode === 'preview' && activeLanguage === 'markdown' ? (
          <div
            className="sp-preview-pane"
            onDoubleClick={() => void handleChangeMode('source')}
            title="双击切回源码编辑"
          >
            {content.trim() ? (
              <Markdown text={content} />
            ) : (
              <p className="sp-preview-empty">当前页面为空，双击或点击底部「源码」开始记录…</p>
            )}
          </div>
        ) : activeMode === 'rich' && activeLanguage === 'markdown' ? (
          <ScratchRichEditor
            ref={editorRef}
            pageId={activeId}
            value={content}
            onChange={handleContentChange}
            onSaveNow={() => void flushSave()}
            onComposingChange={handleComposingChange}
          />
        ) : (
          <ScratchCodeEditor
            ref={editorRef}
            pageId={activeId}
            value={content}
            language={activeLanguage}
            showLineNumbers={showLineNumbers}
            wordWrap={wordWrap}
            stateCache={tabStateCacheRef.current}
            callbacksRef={cmCallbacksRef}
            applyingRef={cmApplyingRef}
            clipboardState={cmClipboardStateRef.current}
            onTabActivated={handleTabActivated}
          />
        )}

        {findOpen && isSourceMode && (
          <div className="sp-find-bar" role="region" aria-label="查找与替换">
            <button
              type="button"
              className={'sp-find-chevron' + (findShowReplace ? ' is-open' : '')}
              aria-label={findShowReplace ? '收起替换栏' : '展开替换栏'}
              aria-expanded={findShowReplace}
              title={findShowReplace ? '收起替换栏' : '展开替换栏 (⌘⌥F)'}
              onClick={() => setFindShowReplace((v) => !v)}
            >
              <svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 2.5L7.5 6L4 9.5" />
              </svg>
            </button>
            <div className="sp-find-rows">
              <div className="sp-find-row">
                <div className={'sp-find-input-wrap' + (!findStats.valid ? ' is-invalid' : '')}>
                  <input
                    ref={findInputRef}
                    type="text"
                    className="sp-find-input"
                    aria-label="查找关键词"
                    placeholder="查找"
                    value={findText}
                    onChange={(e) => setFindText(e.target.value)}
                    onCompositionStart={findImeRef.current.onCompositionStart}
                    onCompositionEnd={findImeRef.current.onCompositionEnd}
                    onKeyDown={(e) => {
                      if (findImeRef.current.isComposing(e)) return
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        handleFindStep(e.shiftKey ? 'prev' : 'next')
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        closeFindBar(true)
                      }
                    }}
                  />
                  <div className="sp-find-flags">
                    <button
                      type="button"
                      className="sp-find-flag"
                      aria-pressed={findCaseSensitive}
                      title="区分大小写"
                      onClick={() => setFindCaseSensitive((v) => !v)}
                    >
                      Aa
                    </button>
                    <button
                      type="button"
                      className="sp-find-flag"
                      aria-pressed={findWholeWord}
                      title="全词匹配"
                      onClick={() => setFindWholeWord((v) => !v)}
                    >
                      ab
                    </button>
                    <button
                      type="button"
                      className="sp-find-flag"
                      aria-pressed={findRegexp}
                      title="使用正则表达式"
                      onClick={() => setFindRegexp((v) => !v)}
                    >
                      .*
                    </button>
                  </div>
                </div>
                <span
                  className={
                    'sp-find-count' +
                    ((findText && (!findStats.valid || findStats.total === 0)) ? ' is-empty' : '')
                  }
                  aria-live="polite"
                >
                  {matchCounterText}
                </span>
                <button
                  type="button"
                  className="sp-find-icon-btn"
                  aria-label="上一个匹配"
                  title="上一个匹配 (⇧Enter / ⌘⇧G)"
                  disabled={!findText || !findStats.valid || findStats.total === 0}
                  onClick={() => handleFindStep('prev')}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="sp-find-icon-btn"
                  aria-label="下一个匹配"
                  title="下一个匹配 (Enter / ⌘G)"
                  disabled={!findText || !findStats.valid || findStats.total === 0}
                  onClick={() => handleFindStep('next')}
                >
                  ↓
                </button>
                <button
                  type="button"
                  className="sp-find-icon-btn"
                  aria-label="关闭查找"
                  title="关闭 (Esc)"
                  onClick={() => closeFindBar(true)}
                >
                  ×
                </button>
              </div>

              {findShowReplace && (
                <div className="sp-find-row">
                  <div className="sp-find-input-wrap">
                    <input
                      ref={replaceInputRef}
                      type="text"
                      className="sp-find-input"
                      aria-label="替换为"
                      placeholder="替换为"
                      value={replaceText}
                      onChange={(e) => setReplaceText(e.target.value)}
                      onCompositionStart={replaceImeRef.current.onCompositionStart}
                      onCompositionEnd={replaceImeRef.current.onCompositionEnd}
                      onKeyDown={(e) => {
                        if (replaceImeRef.current.isComposing(e)) return
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          handleReplaceAction(e.metaKey || e.ctrlKey ? 'replaceAll' : 'replace')
                        } else if (e.key === 'Escape') {
                          e.preventDefault()
                          closeFindBar(true)
                        }
                      }}
                    />
                  </div>
                  <button
                    type="button"
                    className="sp-find-action-btn"
                    title="替换当前匹配 (Enter)"
                    disabled={!findText || !findStats.valid || findStats.total === 0}
                    onClick={() => handleReplaceAction('replace')}
                  >
                    替换
                  </button>
                  <button
                    type="button"
                    className="sp-find-action-btn"
                    title="全部替换 (⌘Enter)"
                    disabled={!findText || !findStats.valid || findStats.total === 0}
                    onClick={() => handleReplaceAction('replaceAll')}
                  >
                    全部
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {gotoOpen && isSourceMode && (
          <form className="sp-goto-bar" role="dialog" aria-label="跳转到行" onSubmit={handleGoToSubmit}>
            <div className="sp-goto-input-row">
              <span className="sp-goto-prefix" aria-hidden="true">:</span>
              <input
                ref={gotoInputRef}
                type="text"
                className="sp-goto-input"
                aria-label="输入目标行号"
                placeholder="输入行号（如 42、42:10、+10、50%）"
                value={gotoDraft}
                onChange={(e) => setGotoDraft(e.target.value)}
                onCompositionStart={gotoImeRef.current.onCompositionStart}
                onCompositionEnd={gotoImeRef.current.onCompositionEnd}
                onBlur={(e) => {
                  if (!e.currentTarget.form?.contains(e.relatedTarget)) {
                    closeGoToLine(false)
                  }
                }}
                onKeyDown={(e) => {
                  if (gotoImeRef.current.isComposing(e)) return
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    closeGoToLine(true)
                  }
                }}
              />
              <button type="submit" className="sp-mini-btn is-primary" disabled={!gotoPreview.valid}>
                跳转
              </button>
            </div>
            <div className="sp-goto-hint">
              {!gotoDraft.trim()
                ? `当前第 ${cursorInfo.line} 行，第 ${cursorInfo.col} 列 · 共 ${lineCount} 行`
                : gotoPreview.valid
                  ? `将跳转到第 ${gotoPreview.line} 行，第 ${gotoPreview.col} 列（Enter 确认，Esc 取消）`
                  : '格式示例：42（行号）、42:10（行:列）、+10/-10（相对）、50%（百分比）'}
            </div>
          </form>
        )}

        {trashOpen && (
          <aside className="sp-popover sp-trash-popover" aria-label="最近关闭的随手记">
            <header className="sp-popover-head">
              <strong>最近关闭（回收站）</strong>
              <div>
                {closed.length > 0 && (
                  <button
                    type="button"
                    className="sp-link-btn is-danger"
                    onClick={() => void handlePurgeClosed('')}
                  >
                    清空
                  </button>
                )}
                <button type="button" className="sp-link-btn" onClick={() => setTrashOpen(false)}>
                  关闭
                </button>
              </div>
            </header>
            {closed.length === 0 ? (
              <p className="sp-popover-empty">暂无已关闭的非空临时页。关闭带内容的标签页会自动暂存于此。</p>
            ) : (
              <ul className="sp-trash-list">
                {closed.map((item) => (
                  <li key={item.id} className="sp-trash-item">
                    <div className="sp-trash-meta">
                      <span className="sp-trash-title">{item.title}</span>
                      <span className="sp-trash-time">{formatClosedTime(item.closedAt)}</span>
                    </div>
                    {item.preview && <p className="sp-trash-preview">{item.preview}</p>}
                    <div className="sp-trash-actions">
                      <button
                        type="button"
                        className="sp-mini-btn is-primary"
                        onClick={() => void handleRestoreClosed(item.id)}
                      >
                        恢复标签页
                      </button>
                      <button
                        type="button"
                        className="sp-mini-btn"
                        onClick={() => void handlePurgeClosed(item.id)}
                      >
                        彻底删除
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        )}

        {promoteOpen && (
          <form className="sp-popover sp-promote-popover" onSubmit={handlePromoteSubmit}>
            <header className="sp-popover-head">
              <strong>转存为正式笔记</strong>
              <button type="button" className="sp-link-btn" onClick={() => setPromoteOpen(false)}>
                取消
              </button>
            </header>
            <label className="sp-field">
              <span>目标空间</span>
              <div className="sp-segmented">
                <button
                  type="button"
                  aria-pressed={promoteTarget === 'notes'}
                  onClick={() => setPromoteTarget('notes')}
                >
                  普通笔记
                </button>
                <button
                  type="button"
                  aria-pressed={promoteTarget === 'journal'}
                  onClick={() => setPromoteTarget('journal')}
                >
                  具身日志
                </button>
              </div>
            </label>
            <label className="sp-field">
              <span>归档分类</span>
              <select value={promoteGroup} onChange={(e) => setPromoteGroup(e.target.value)}>
                {PROMOTE_GROUPS.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
            </label>
            <label className="sp-field">
              <span>笔记标题</span>
              <input
                type="text"
                value={promoteTitle}
                onChange={(e) => setPromoteTitle(e.target.value)}
                placeholder="输入标题…"
                autoFocus
              />
            </label>
            <label className="sp-checkbox">
              <input
                type="checkbox"
                checked={promoteCloseAfter}
                onChange={(e) => setPromoteCloseAfter(e.target.checked)}
              />
              <span>转存后关闭当前临时页（仍可在最近关闭中找回）</span>
            </label>
            <div className="sp-promote-foot">
              <button type="submit" className="sp-mini-btn is-primary" disabled={promoting}>
                {promoting ? '正在转存…' : '确认转存'}
              </button>
            </div>
          </form>
        )}

        {toast && (
          <div className="sp-toast" role="status">
            <span>{toast.text}</span>
            {toast.docId && (
              <button
                type="button"
                className="sp-toast-action"
                onClick={() => openPromotedNote(toast.target, toast.docId)}
              >
                打开笔记 ↗
              </button>
            )}
          </div>
        )}
      </div>

      <footer className="sp-statusbar">
        <div className="sp-status-left">
          <span className={'sp-save-pill is-' + saveState} title="类似 VS Code 热退出：本地实时自动落盘，重启 Siling 后原样恢复">
            {saveState === 'saving'
              ? '保存中…'
              : saveState === 'dirty'
                ? '● 编辑中'
                : saveState === 'error'
                  ? '保存失败'
                  : '✓ 已保护'}
          </span>
          {isSourceMode && (
            <button
              type="button"
              className="sp-status-btn"
              title="跳转到指定行 (⌃G)"
              onClick={openGoToLine}
            >
              Ln {cursorInfo.line}, Col {cursorInfo.col}
              {cursorInfo.selected > 0 ? ` (${cursorInfo.selected} 选中)` : ''}
            </button>
          )}
          <span className="sp-status-meta">
            {charCount} 字 · {lineCount} 行
          </span>
        </div>

        <div className="sp-status-right">
          {isSourceMode && (
            <>
              <button
                type="button"
                className={'sp-status-btn sp-toggle-btn' + (showLineNumbers ? ' is-on' : '')}
                aria-pressed={showLineNumbers}
                title="显示或隐藏行号与折叠栏"
                onClick={toggleLineNumbers}
              >
                行号
              </button>
              <button
                type="button"
                className={'sp-status-btn sp-toggle-btn' + (wordWrap ? ' is-on' : '')}
                aria-pressed={wordWrap}
                title="切换自动换行 (⌥Z)"
                onClick={toggleWordWrap}
              >
                换行
              </button>
            </>
          )}

          {activeLanguage === 'markdown' && (
            <div className="sp-mode-switch" role="group" aria-label="Markdown 视图模式">
              <button
                type="button"
                aria-pressed={activeMode === 'source'}
                title="CodeMirror 源码编辑模式"
                onClick={() => void handleChangeMode('source')}
              >
                源码
              </button>
              <button
                type="button"
                aria-pressed={activeMode === 'preview'}
                title="Markdown 实时渲染预览"
                onClick={() => void handleChangeMode('preview')}
              >
                预览
              </button>
              <button
                type="button"
                aria-pressed={activeMode === 'rich'}
                title="Milkdown 所见即所得富文本编辑（与笔记同款）"
                onClick={() => void handleChangeMode('rich')}
              >
                富文本
              </button>
            </div>
          )}

          <select
            className="sp-lang-select"
            aria-label="语法高亮语言"
            title="切换语法高亮模式"
            value={activeLanguage}
            onChange={(e) => void handleChangeLanguage(e.target.value)}
          >
            {languages.map((lang) => (
              <option key={lang.id} value={lang.id}>
                {lang.label}
              </option>
            ))}
          </select>

          <button
            type="button"
            className="sp-status-btn"
            title="复制当前临时页全部内容"
            onClick={() => void handleCopyAll()}
          >
            {copiedFlash ? '✓ 已复制' : '复制'}
          </button>

          <button
            type="button"
            className="sp-status-btn is-accent"
            title="将当前临时页转存为普通笔记或具身学习日志"
            onClick={openPromoteDialog}
          >
            转存笔记
          </button>
        </div>
      </footer>
    </section>
  )
}
