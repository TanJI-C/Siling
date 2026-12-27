import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { editorViewCtx, parserCtx } from '@milkdown/kit/core'
import { Slice } from '@milkdown/kit/prose/model'
import { Plugin, PluginKey, Selection, TextSelection } from '@milkdown/kit/prose/state'
import { $prose } from '@milkdown/kit/utils'
import { EditorState, Transaction } from '@codemirror/state'
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  keymap,
  placeholder as cmPlaceholder,
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { diffLines } from 'diff'
import {
  CREPE_OVERLAY_SELECTOR,
  applyCrepeReplaceAll,
  createSilingCrepeBuilder,
  formatCrepe,
  handleCrepeSharedKeyDown,
  handleMultiCharPrefix,
  serializeCrepeDoc,
} from './crepe-shared.mjs'
import {
  mdToCrepe,
  normalizeHeadingText,
  resolveJournalImageUrl,
  resolveJournalLink,
} from './journal-crepe-md.mjs'
import { excerptLimit } from './journal-excerpts.mjs'

const sourceHighlight = HighlightStyle.define([
  { tag: tags.heading1, class: 'jr-md-h1' },
  { tag: tags.heading2, class: 'jr-md-h2' },
  { tag: [tags.heading3, tags.heading4, tags.heading5, tags.heading6], class: 'jr-md-heading' },
  { tag: tags.strong, fontWeight: 'bold' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.url, tags.link], class: 'jr-md-link' },
  { tag: tags.monospace, class: 'jr-md-code' },
  { tag: [tags.processingInstruction, tags.meta, tags.contentSeparator], class: 'jr-md-mark' },
  { tag: tags.quote, class: 'jr-md-quote' },
])

const journalPluginKey = new PluginKey('SILING_JOURNAL_INTEGRATION')

function formatSourceView(view, kind) {
  if (!view || view.composing) return false
  const { from, to } = view.state.selection.main
  const original = view.state.sliceDoc(from, to)
  const marker = kind === 'bold' ? '**' : '*'
  const insert = view.state.toText(
    kind === 'link' ? '[' + (original || '链接文字') + '](url)' : marker + original + marker,
  )
  const anchor = kind === 'link' ? from + insert.length - 4 : from + marker.length
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor, head: anchor + (kind === 'link' ? 3 : to - from) },
    userEvent: 'input',
  })
  view.focus()
  return true
}

function insertAtEndSource(view, body) {
  const end = view.state.doc.length
  const leading = end ? (view.state.doc.lineAt(end).length ? '\n\n' : '\n') : ''
  const insert = view.state.toText((leading + body.trim() + '\n').replace(/\r?\n/g, view.state.lineBreak))
  view.dispatch({
    changes: { from: end, insert },
    selection: { anchor: end + insert.length },
    scrollIntoView: true,
    userEvent: 'input',
  })
  view.focus()
}

function jumpToSource(view, heading) {
  let pos = 0
  if (!heading) pos = view.state.doc.length
  else {
    const target = normalizeHeadingText(heading)
    for (const line of view.state.doc.iterLines()) {
      if (/^#{1,6}\s+/.test(line) && normalizeHeadingText(line) === target) break
      pos += line.length + 1
    }
    if (pos > view.state.doc.length) return
  }
  view.dispatch({
    selection: { anchor: pos },
    effects: EditorView.scrollIntoView(pos, { y: 'center' }),
  })
  view.focus()
}

function insertAtEndCrepe(crepe, body, lineBreak) {
  let nextText = null
  crepe.editor.action((ctx) => {
    const view = ctx.get(editorViewCtx)
    const current = serializeCrepeDoc(ctx, view.state.doc, lineBreak)
    const trimmedCurrent = current.replace(/(?:\r?\n)+$/, '')
    const sep = trimmedCurrent ? lineBreak + lineBreak : ''
    nextText = trimmedCurrent + sep + body.trim().replace(/\r?\n/g, lineBreak) + lineBreak
    const parser = ctx.get(parserCtx)
    const doc = parser(mdToCrepe(nextText))
    if (!doc) return
    const { state } = view
    const tr = state.tr.replace(0, state.doc.content.size, new Slice(doc.content, 0, 0))
    view.dispatch(tr.setSelection(Selection.atEnd(tr.doc)).scrollIntoView())
    view.focus()
  })
  return nextText
}

function jumpToCrepe(crepe, heading) {
  crepe.editor.action((ctx) => {
    const view = ctx.get(editorViewCtx)
    if (!heading) {
      const tr = view.state.tr.setSelection(Selection.atEnd(view.state.doc)).scrollIntoView()
      view.dispatch(tr)
      view.focus()
      return
    }
    const target = normalizeHeadingText(heading)
    let foundPos = null
    view.state.doc.descendants((node, pos) => {
      if (foundPos !== null) return false
      if (node.type.name === 'heading' && normalizeHeadingText(node.textContent) === target) {
        foundPos = pos
        return false
      }
      return true
    })
    if (foundPos === null) return
    const tr = view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(foundPos + 1))).scrollIntoView()
    view.dispatch(tr)
    const dom = view.nodeDOM(foundPos)
    if (dom instanceof Element) dom.scrollIntoView({ block: 'center' })
    view.focus()
  })
}

function Diff({ before, after }) {
  return (
    <div className="lw-diff">
      {diffLines(before, after).map((line, i) => (
        <pre key={i} className={line.added ? 'added' : line.removed ? 'removed' : ''}>
          {line.value}
        </pre>
      ))}
    </div>
  )
}

const descriptions = {
  bold: ['加粗', '⌘/Ctrl+B'],
  italic: ['斜体', '⌘/Ctrl+I'],
  link: ['插入链接', '⌘/Ctrl+K'],
}

export function JournalEditor({
  buffer,
  journal,
  selectionChanged,
  selectionFinished,
  appendQuote,
  quoteAdded,
  children,
  subbar,
  intent,
  suggestion,
  dismiss,
  afterSave,
  requestDelete,
  deleteLabel = '删除日志',
}) {
  useSyncExternalStore(buffer.subscribe, buffer.snapshot)
  const crepeRef = useRef(null)
  const sourceViewRef = useRef(null)
  const host = useRef(null)
  const observedWrite = useRef(buffer.lastWrite)
  const handling = useRef(false)
  const consumed = useRef(null)
  const lastAppliedMd = useRef(buffer.text)
  const pendingCrepeSync = useRef(false)
  const lineBreakRef = useRef(buffer.text.includes('\r\n') ? '\r\n' : '\n')
  const [sourceMode, setSourceMode] = useState(false)
  const [crepeReady, setCrepeReady] = useState(false)
  const latest = useRef(null)
  latest.current = { selectionChanged, selectionFinished, journal, buffer, intent }
  const [compare, setCompare] = useState(false)
  const [bubble, setBubble] = useState(null)

  useEffect(() => {
    if (observedWrite.current !== buffer.lastWrite) {
      observedWrite.current = buffer.lastWrite
      afterSave()
    }
  }, [buffer.lastWrite, afterSave])

  function flushCrepePending(crepeInstance) {
    const inst = crepeInstance || crepeRef.current
    if (!inst || !pendingCrepeSync.current) return
    pendingCrepeSync.current = false
    try {
      inst.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx)
        const nextMd = serializeCrepeDoc(ctx, view.state.doc, lineBreakRef.current)
        if (nextMd !== lastAppliedMd.current) {
          lastAppliedMd.current = nextMd
          latest.current.buffer.edit(nextMd)
        }
      })
    } catch {
      /* Editor already destroyed. */
    }
  }

  // Mount Milkdown Crepe WYSIWYG editor (default mode).
  useEffect(() => {
    if (sourceMode) return
    const container = host.current
    if (!container) return
    let disposed = false
    let mountedCrepe = null
    setCrepeReady(false)
    lineBreakRef.current = buffer.text.includes('\r\n') ? '\r\n' : '\n'
    lastAppliedMd.current = buffer.text
    pendingCrepeSync.current = false

    const builder = createSilingCrepeBuilder({
      root: container,
      defaultValue: buffer.text,
      placeholderText: '输入 / 插入块，或开始写 Markdown…',
      placeholderMode: 'block',
      ariaLabel: 'Markdown 正文',
      enableImageBlock: true,
      imageBlockOptions: {
        proxyDomURL: (url) => resolveJournalImageUrl(url, latest.current.journal),
      },
    })

    const integrationPlugin = $prose((ctx) => {
      let pointerDownPos = null
      return new Plugin({
        key: journalPluginKey,
        view: () => ({
          update(view, prevState) {
            if (disposed) return
            const docChanged = !view.state.doc.eq(prevState.doc)
            if (docChanged) {
              setBubble(null)
              latest.current.selectionFinished('')
              if (!handling.current) {
                if (latest.current.buffer.composing) {
                  pendingCrepeSync.current = true
                } else {
                  pendingCrepeSync.current = false
                  const nextMd = serializeCrepeDoc(ctx, view.state.doc, lineBreakRef.current)
                  if (nextMd !== lastAppliedMd.current) {
                    lastAppliedMd.current = nextMd
                    latest.current.buffer.edit(nextMd)
                  }
                }
              }
            }
            if (docChanged || !view.state.selection.eq(prevState.selection)) {
              const { from, to } = view.state.selection
              const selected = from === to ? '' : view.state.doc.textBetween(from, to, '\n')
              latest.current.selectionChanged(selected)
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
                flushCrepePending(mountedCrepe)
                latest.current.buffer.flush()
              },
              onFormatLink: () => formatCrepe(mountedCrepe, 'link'),
            })
          },
          handleDOMEvents: {
            compositionstart() {
              latest.current.buffer.composing = true
              return false
            },
            compositionend() {
              latest.current.buffer.composing = false
              flushCrepePending(mountedCrepe)
              latest.current.buffer.schedule()
              return false
            },
            blur() {
              flushCrepePending(mountedCrepe)
              latest.current.buffer.flush()
              return false
            },
            pointerdown(_view, event) {
              pointerDownPos = { x: event.clientX, y: event.clientY }
              return false
            },
            click(_view, event) {
              if (event.altKey || event.button !== 0) return false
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
              const api = latest.current.journal
              const resolved = resolveJournalLink(href, api)
              if (!resolved) return false
              const { dest, isWiki } = resolved
              if (dest?.kind === 'doc' || dest?.kind === 'note') {
                event.preventDefault()
                event.stopPropagation()
                api.open(dest)
                return true
              }
              if ((isWiki || event.metaKey || event.ctrlKey) && (dest?.kind === 'asset' || dest?.kind === 'web')) {
                event.preventDefault()
                event.stopPropagation()
                window.open(
                  dest.kind === 'asset' ? api.asset(dest.id) : dest.url,
                  '_blank',
                  'noopener,noreferrer',
                )
                return true
              }
              if ((event.metaKey || event.ctrlKey) && /^https?:\/\//i.test(href)) {
                event.preventDefault()
                event.stopPropagation()
                window.open(href, '_blank', 'noopener,noreferrer')
                return true
              }
              if (isWiki) {
                event.preventDefault()
                return true
              }
              return false
            },
          },
        },
      })
    })

    builder.editor.use(integrationPlugin)

    const createPromise = builder.create().then(() => {
      if (disposed) {
        return builder.destroy()
      }
      mountedCrepe = builder
      crepeRef.current = builder
      setCrepeReady(true)
    })

    const onContainerClick = (event) => {
      const target = event.target instanceof Element ? event.target : null
      const tooltipAnchor = target?.closest('.milkdown-link-preview a[href]')
      if (!tooltipAnchor) return
      const href = tooltipAnchor.getAttribute('href') || ''
      const api = latest.current.journal
      const resolved = resolveJournalLink(href, api)
      if (!resolved?.dest) return
      if (resolved.dest.kind === 'doc' || resolved.dest.kind === 'note') {
        event.preventDefault()
        api.open(resolved.dest)
      } else if (resolved.dest.kind === 'asset' || resolved.dest.kind === 'web') {
        event.preventDefault()
        window.open(
          resolved.dest.kind === 'asset' ? api.asset(resolved.dest.id) : resolved.dest.url,
          '_blank',
          'noopener,noreferrer',
        )
      }
    }
    container.addEventListener('click', onContainerClick, true)

    return () => {
      disposed = true
      container.removeEventListener('click', onContainerClick, true)
      flushCrepePending(mountedCrepe)
      buffer.composing = false
      buffer.flush()
      crepeRef.current = null
      setCrepeReady(false)
      void createPromise.then(() => {
        if (mountedCrepe) return mountedCrepe.destroy().catch(() => {})
      })
    }
  }, [buffer, sourceMode])

  // Mount clean CodeMirror 6 raw Markdown editor when user toggles "源码" mode.
  useLayoutEffect(() => {
    if (!sourceMode) return
    const container = host.current
    if (!container) return
    lineBreakRef.current = buffer.text.includes('\r\n') ? '\r\n' : '\n'
    lastAppliedMd.current = buffer.text
    const view = new EditorView({
      parent: container,
      state: EditorState.create({
        doc: buffer.text,
        extensions: [
          EditorState.lineSeparator.of(lineBreakRef.current),
          EditorView.contentAttributes.of({
            role: 'textbox',
            'aria-label': 'Markdown 正文',
            spellcheck: 'false',
            autocapitalize: 'off',
          }),
          EditorView.lineWrapping,
          drawSelection({ cursorBlinkRate: 1000 }),
          dropCursor(),
          highlightActiveLine(),
          markdown({ base: markdownLanguage, completeHTMLTags: false }),
          syntaxHighlighting(sourceHighlight),
          history(),
          cmPlaceholder('开始写 Markdown…'),
          keymap.of([
            {
              key: 'Mod-s',
              run: () => {
                buffer.flush()
                return true
              },
            },
            { key: 'Mod-b', run: (v) => formatSourceView(v, 'bold') },
            { key: 'Mod-i', run: (v) => formatSourceView(v, 'italic') },
            { key: 'Mod-k', run: (v) => formatSourceView(v, 'link') },
            indentWithTab,
            ...historyKeymap,
            ...defaultKeymap,
          ]),
          EditorView.domEventHandlers({
            compositionstart() {
              buffer.composing = true
            },
            compositionend() {
              buffer.composing = false
              buffer.schedule()
            },
            blur() {
              buffer.flush()
            },
            mousedown(e, v) {
              if (!(e.metaKey || e.ctrlKey) || e.button !== 0) return false
              const at = v.posAtCoords({ x: e.clientX, y: e.clientY })
              if (at === null) return false
              const line = v.state.doc.lineAt(at)
              for (const match of line.text.matchAll(
                /!?\[\[([^\]\n|]+)(?:\|[^\]\n]*)?\]\]|!?\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)\n]+))(?:\s+["'][^"']*["'])?\s*\)/g,
              )) {
                if (at - line.from < match.index || at - line.from >= match.index + match[0].length) continue
                const raw = match[1] || match[2] || match[3]
                const api = latest.current.journal
                const dest = api.links[raw] || api.links[encodeURI(raw)]
                if (!dest) continue
                if (dest.kind === 'doc' || dest.kind === 'note') api.open(dest)
                else if (dest.kind === 'asset' || dest.kind === 'web')
                  window.open(
                    dest.kind === 'asset' ? api.asset(dest.id) : dest.url,
                    '_blank',
                    'noopener,noreferrer',
                  )
                e.preventDefault()
                return true
              }
              return false
            },
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !handling.current) {
              const next = update.state.sliceDoc()
              lastAppliedMd.current = next
              buffer.edit(next)
            }
            if (update.docChanged) {
              setBubble(null)
              latest.current.selectionFinished('')
            }
            if (update.selectionSet || update.docChanged) {
              const { from, to } = update.state.selection.main
              latest.current.selectionChanged(update.state.sliceDoc(from, to))
            }
          }),
        ],
      }),
    })
    sourceViewRef.current = view
    return () => {
      buffer.composing = false
      buffer.flush()
      view.destroy()
      sourceViewRef.current = null
    }
  }, [buffer, sourceMode])

  // Selection -> "追加到 Chat" quote bubble and lifecycle flush listeners.
  useEffect(() => {
    const source = host.current
    if (!source) return
    let pointerId = null
    let extending = false
    const navigationKey = /^(Arrow(Left|Right|Up|Down)|Home|End|Page(Up|Down))$/

    function finishSelection(event) {
      const targetEl = event.target instanceof Element ? event.target : null
      if (targetEl?.closest(CREPE_OVERLAY_SELECTOR)) return

      const range = source.ownerDocument.getSelection()
      let text = ''
      let rect = null

      if (sourceMode && sourceViewRef.current) {
        const view = sourceViewRef.current
        if (view.hasFocus) {
          const { from, to, head } = view.state.selection.main
          text = view.state.sliceDoc(from, to)
          if (text) rect = view.coordsAtPos(head)
        }
      } else if (
        range &&
        !range.isCollapsed &&
        source.contains(range.anchorNode) &&
        source.contains(range.focusNode)
      ) {
        // Read the live DOM selection first: browser keyboard/pointer gestures update
        // window.getSelection() synchronously, ahead of ProseMirror's selectionchange sync.
        text = range.toString()
        const edge = source.ownerDocument.createRange()
        edge.setStart(range.focusNode, range.focusOffset)
        edge.collapse(true)
        rect = edge.getBoundingClientRect()
        if (!rect.height) rect = range.getRangeAt(0).getBoundingClientRect()
      } else if (!sourceMode && crepeRef.current) {
        try {
          crepeRef.current.editor.action((ctx) => {
            const view = ctx.get(editorViewCtx)
            const { from, to } = view.state.selection
            if (from !== to) {
              text = view.state.doc.textBetween(from, to, '\n')
              const coords = view.coordsAtPos(to)
              if (coords) {
                rect = {
                  left: coords.left,
                  right: coords.right,
                  top: coords.top,
                  bottom: coords.bottom,
                  height: coords.bottom - coords.top,
                }
              }
            }
          })
        } catch {
          /* Ignore transient selection read while mounting. */
        }
      }

      latest.current.selectionChanged(text)
      latest.current.selectionFinished(text.trim() ? text : '')
      if (!text.trim() || text.length > excerptLimit || !rect) {
        setBubble(null)
        return
      }

      const frame = source.parentElement.getBoundingClientRect()
      // In Crepe mode, place the quote bubble below the selection by default so it never
      // collides with Crepe's floating formatting toolbar (which appears above).
      const preferBelow = !sourceMode
      const hasSpaceBelow = rect.bottom + 42 <= frame.bottom
      const hasSpaceAbove = rect.top > Math.max(0, frame.top) + 38
      const above = preferBelow ? (!hasSpaceBelow && hasSpaceAbove) : hasSpaceAbove
      const x = event.type === 'pointerup' ? event.clientX : rect.left
      setBubble({
        text,
        above,
        left: Math.max(4, Math.min(frame.width - 108, x - frame.left - 48)),
        top: (above ? rect.top - 5 : rect.bottom + 6) - frame.top,
      })
    }

    const pointerDown = (event) => {
      const targetEl = event.target instanceof Element ? event.target : null
      if (targetEl?.closest(CREPE_OVERLAY_SELECTOR)) return
      if (event.isPrimary && event.button === 0) pointerId = event.pointerId
    }
    const pointerUp = (event) => {
      if (event.pointerId !== pointerId) return
      pointerId = null
      finishSelection(event)
    }
    const pointerCancel = () => {
      pointerId = null
    }
    const keyDown = (event) => {
      if (event.shiftKey && navigationKey.test(event.key)) extending = true
    }
    const keyUp = (event) => {
      if (
        (extending && event.key === 'Shift') ||
        (!event.shiftKey && navigationKey.test(event.key)) ||
        ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a')
      ) {
        extending = false
        finishSelection(event)
      }
    }
    const hideBubble = () => setBubble(null)
    const dismissOutside = (event) => {
      if (!event.target.closest?.('.jr-quote-bubble')) hideBubble()
    }
    const escape = (event) => {
      if (event.key === 'Escape') hideBubble()
    }
    const flush = () => {
      flushCrepePending()
      buffer.flush()
    }
    const visibility = () => {
      if (document.hidden) flush()
    }

    document.addEventListener('pointerdown', dismissOutside, true)
    document.addEventListener('keydown', escape, true)
    document.addEventListener('scroll', hideBubble, true)
    window.addEventListener('resize', hideBubble)
    source.addEventListener('pointerdown', pointerDown, true)
    window.addEventListener('pointerup', pointerUp, true)
    window.addEventListener('pointercancel', pointerCancel, true)
    source.addEventListener('keydown', keyDown, true)
    source.addEventListener('keyup', keyUp, true)
    window.addEventListener('pagehide', flush)
    window.addEventListener('online', flush)
    document.addEventListener('visibilitychange', visibility)

    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true)
      document.removeEventListener('keydown', escape, true)
      document.removeEventListener('scroll', hideBubble, true)
      window.removeEventListener('resize', hideBubble)
      source.removeEventListener('pointerdown', pointerDown, true)
      window.removeEventListener('pointerup', pointerUp, true)
      window.removeEventListener('pointercancel', pointerCancel, true)
      source.removeEventListener('keydown', keyDown, true)
      source.removeEventListener('keyup', keyUp, true)
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('online', flush)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [buffer, sourceMode])

  // Applying an external disk update must never feed back into autosave or remount a focused editor.
  useLayoutEffect(() => {
    if (buffer.composing) return
    if (sourceMode) {
      const view = sourceViewRef.current
      if (!view || view.state.sliceDoc() === buffer.text || view.composing) return
      handling.current = true
      try {
        const before = view.state.doc
        const after = view.state.toText(buffer.text)
        let start = 0
        const a = before.toString()
        const b = after.toString()
        while (start < a.length && start < b.length && a[start] === b[start]) start++
        let last = a.length
        let end = b.length
        while (last > start && end > start && a[last - 1] === b[end - 1]) {
          last--
          end--
        }
        lastAppliedMd.current = buffer.text
        view.dispatch({
          changes: { from: start, to: last, insert: after.slice(start, end) },
          annotations: Transaction.addToHistory.of(false),
        })
      } finally {
        handling.current = false
      }
      return
    }

    if (!crepeReady || !crepeRef.current) return
    if (buffer.text === lastAppliedMd.current) return
    handling.current = true
    try {
      lastAppliedMd.current = buffer.text
      applyCrepeReplaceAll(crepeRef.current, buffer.text, { addToHistory: false })
    } finally {
      handling.current = false
    }
  }, [buffer, buffer.text, sourceMode, crepeReady])

  // Refresh resolved local asset images if journal.links changes after initial mount.
  const linkSignature = JSON.stringify(journal.links)
  useEffect(() => {
    if (sourceMode || !crepeReady || !crepeRef.current || !host.current) return
    // Trigger re-resolution for any unresolved local images if links arrived asynchronously.
    for (const img of host.current.querySelectorAll('img[src^="#journal-wiki-img:"]')) {
      const resolved = resolveJournalImageUrl(img.getAttribute('src'), journal)
      if (resolved && resolved !== img.getAttribute('src')) img.setAttribute('src', resolved)
    }
  }, [linkSignature, sourceMode, crepeReady, journal])

  // Execute navigation / append intents once the active editor is ready.
  useEffect(() => {
    if (!intent || consumed.current === intent || intent.id !== buffer.id) return
    if (sourceMode) {
      const view = sourceViewRef.current
      if (!view) return
      consumed.current = intent
      if (intent.kind === 'append') insertAtEndSource(view, intent.text)
      else if (intent.kind === 'end' || intent.heading) jumpToSource(view, intent.heading)
      return
    }
    if (!crepeReady || !crepeRef.current) return
    consumed.current = intent
    if (intent.kind === 'append') {
      const next = insertAtEndCrepe(crepeRef.current, intent.text, lineBreakRef.current)
      if (next !== null && lastAppliedMd.current !== next) {
        lastAppliedMd.current = next
        buffer.edit(next)
      }
    } else if (intent.kind === 'end' || intent.heading) {
      jumpToCrepe(crepeRef.current, intent.heading)
    }
  }, [buffer, intent, sourceMode, crepeReady])

  const status = buffer.conflict
    ? '磁盘版本有更新'
    : buffer.error
      ? '保存失败'
      : buffer.sending
        ? '正在保存…'
        : buffer.dirty
          ? '待保存'
          : buffer.revision === null
            ? '新文档'
            : '已保存'

  const accept = () => {
    if (buffer.conflict || buffer.sending) return
    if (suggestion.proposalId) buffer.proposalId = suggestion.proposalId
    if (sourceMode) {
      const view = sourceViewRef.current
      if (!view) return
      if (suggestion.mode === 'edit') {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: suggestion.text },
          userEvent: 'input',
        })
        view.focus()
      } else {
        insertAtEndSource(view, suggestion.text)
      }
    } else if (crepeRef.current) {
      if (suggestion.mode === 'edit') {
        applyCrepeReplaceAll(crepeRef.current, suggestion.text, { addToHistory: true })
        if (lastAppliedMd.current !== suggestion.text) {
          lastAppliedMd.current = suggestion.text
          buffer.edit(suggestion.text)
        }
      } else {
        const next = insertAtEndCrepe(crepeRef.current, suggestion.text, lineBreakRef.current)
        if (next !== null && lastAppliedMd.current !== next) {
          lastAppliedMd.current = next
          buffer.edit(next)
        }
      }
    }
    dismiss(true)
    buffer.flush()
  }

  const toggleMode = () => {
    flushCrepePending()
    buffer.flush()
    setBubble(null)
    setSourceMode((v) => !v)
  }

  return (
    <div className="jr-writing">
      <div className="jr-editorbar">
        <div role="group" aria-label="Markdown 格式" className="jr-format">
          {Object.entries(descriptions).map(([kind, [label, shortcut]]) => (
            <button
              key={kind}
              type="button"
              aria-label={label}
              title={label + ' (' + shortcut + ')'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() =>
                sourceMode
                  ? formatSourceView(sourceViewRef.current, kind)
                  : formatCrepe(crepeRef.current, kind)
              }
            >
              {kind === 'bold' ? <b>B</b> : kind === 'italic' ? <i>I</i> : <span aria-hidden="true">↗</span>}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="jr-mode-toggle"
          aria-pressed={sourceMode}
          title={sourceMode ? '切换回 Milkdown 所见即所得编辑' : '切换为 Markdown 源码编辑'}
          onClick={toggleMode}
        >
          {sourceMode ? '富文本' : '源码'}
        </button>
        {children}
        <span role="status" aria-live="polite" className="jr-save-state" data-pending={buffer.dirty || buffer.sending}>
          {status}
        </span>
        {buffer.revision !== null && (
          <button
            type="button"
            disabled={buffer.dirty || buffer.sending || !!buffer.conflict}
            onClick={() => requestDelete(buffer.revision)}
          >
            {deleteLabel}
          </button>
        )}
      </div>
      {subbar}
      {buffer.storageFailed && buffer.dirty && <p role="alert">浏览器暂存空间不足，离开前请核对保存状态。</p>}
      {buffer.error && !buffer.conflict && (
        <p role="alert" className="lw-error">
          {buffer.error} <button onClick={buffer.flush}>重试保存</button>
        </p>
      )}
      {buffer.conflict && (
        <section className="jr-conflict" role="alert">
          其他编辑器修改了原文件。你的文字已保留，自动保存已暂停。
          <div className="jr-actions">
            <button onClick={() => setCompare(!compare)}>{compare ? '收起差异' : '比较两个版本'}</button>
            <button onClick={() => buffer.resolve(false)}>保留我的版本</button>
            <button onClick={() => buffer.resolve(true)}>采用磁盘版本</button>
          </div>
          {compare && <Diff before={buffer.conflict.body} after={buffer.text} />}
        </section>
      )}
      {suggestion && (
        <section className="jr-suggestion">
          <b>{suggestion.proposalId ? '助手建议' : '上次未提交的草稿'}</b>
          <Diff
            before={buffer.text}
            after={suggestion.mode === 'edit' ? suggestion.text : buffer.text + '\n\n' + suggestion.text}
          />
          <div className="jr-actions">
            <button disabled={!!buffer.conflict || buffer.sending} onClick={accept}>
              采纳到正文
            </button>
            <button onClick={() => dismiss(false)}>关闭建议</button>
          </div>
        </section>
      )}
      <div className="jr-source" data-editor-mode={sourceMode ? 'source' : 'crepe'} ref={host} />
      {bubble && !quoteAdded && (
        <button
          type="button"
          className="jr-quote-bubble"
          data-above={bubble.above}
          style={{ left: bubble.left, top: bubble.top }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            appendQuote(bubble.text)
            setBubble(null)
          }}
        >
          追加到 Chat
        </button>
      )}
    </div>
  )
}
