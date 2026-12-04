import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { EditorState, Transaction } from '@codemirror/state'
import { EditorView, keymap, placeholder } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { diffLines } from 'diff'
import { inlineMarkdown, journalLinksChanged, sourceFocus } from './journal-inline.jsx'
import { excerptLimit } from './journal-excerpts.mjs'

const styles = HighlightStyle.define([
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
function format(view, kind) {
  if (!view || view.composing) return false
  const cell = view.dom.ownerDocument.activeElement
  if (cell?.matches('.jr-cell-input') && view.dom.contains(cell)) {
    const { selectionStart: from, selectionEnd: to } = cell
    const text = cell.value.slice(from, to),
      marker = kind === 'bold' ? '**' : '*'
    const insert = kind === 'link' ? '[' + (text || '链接文字') + '](url)' : marker + text + marker
    cell.setRangeText(insert, from, to, 'end')
    const start = kind === 'link' ? from + insert.length - 4 : from + marker.length
    cell.setSelectionRange(start, start + (kind === 'link' ? 3 : to - from))
    cell.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }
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
    effects: sourceFocus.of(true),
    userEvent: 'input',
  })
  view.focus()
  return true
}
function insertAtEnd(view, body) {
  const end = view.state.doc.length
  const leading = end ? (view.state.doc.lineAt(end).length ? '\n\n' : '\n') : ''
  const insert = view.state.toText((leading + body.trim() + '\n').replace(/\r?\n/g, view.state.lineBreak))
  view.dispatch({
    changes: { from: end, insert },
    selection: { anchor: end + insert.length },
    effects: sourceFocus.of(true),
    scrollIntoView: true,
    userEvent: 'input',
  })
  view.focus()
}
function jumpTo(view, heading) {
  let pos = 0
  if (!heading) pos = view.state.doc.length
  else {
    for (const line of view.state.doc.iterLines()) {
      if (
        /^#{1,6}\s+/.test(line) &&
        line
          .replace(/^#{1,6}\s+/, '')
          .replace(/\\([^\s])/g, '$1')
          .replace(/[*_\x60]/g, '')
          .trim() === heading.replace(/[*_\x60]/g, '')
      )
        break
      pos += line.length + 1
    }
    if (pos > view.state.doc.length) return
  }
  view.dispatch({
    selection: { anchor: pos },
    effects: [sourceFocus.of(true), EditorView.scrollIntoView(pos, { y: 'center' })],
  })
  view.focus()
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
export function JournalEditor({ buffer, journal, selectionChanged, selectionFinished, appendQuote, quoteAdded, children, intent, suggestion, dismiss, afterSave }) {
  useSyncExternalStore(buffer.subscribe, buffer.snapshot)
  const editor = useRef(null),
    host = useRef(null),
    observedWrite = useRef(buffer.lastWrite),
    handling = useRef(false),
    consumed = useRef(null)
  const latest = useRef(null)
  latest.current = { selectionChanged, selectionFinished, journal }
  const [compare, setCompare] = useState(false)
  const [bubble, setBubble] = useState(null)
  useEffect(() => {
    if (observedWrite.current !== buffer.lastWrite) {
      observedWrite.current = buffer.lastWrite
      afterSave()
    }
  }, [buffer.lastWrite, afterSave])
  useLayoutEffect(() => {
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: buffer.text,
        extensions: [
          EditorState.lineSeparator.of(buffer.text.includes('\r\n') ? '\r\n' : '\n'),
          EditorView.contentAttributes.of({
            'aria-label': 'Markdown 正文',
            spellcheck: 'false',
            autocapitalize: 'off',
          }),
          EditorView.lineWrapping,
          inlineMarkdown({ latest, buffer }),
          markdown({ base: markdownLanguage, completeHTMLTags: false }),
          syntaxHighlighting(styles),
          history(),
          placeholder('开始写 Markdown…'),
          keymap.of([
            {
              key: 'Mod-s',
              run: () => {
                buffer.flush()
                return true
              },
            },
            { key: 'Mod-b', run: (v) => format(v, 'bold') },
            { key: 'Mod-i', run: (v) => format(v, 'italic') },
            { key: 'Mod-k', run: (v) => format(v, 'link') },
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
                const raw = match[1] || match[2] || match[3],
                  api = latest.current.journal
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
            if (update.docChanged && !handling.current) buffer.edit(update.state.sliceDoc())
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
    editor.current = view
    // CodeMirror reports every intermediate range during a drag. Only finish a
    // quote at gesture end, including when the pointer is released outside the editor.
    const source = host.current
    let pointerId = null, extending = false
    const navigationKey = /^(Arrow(Left|Right|Up|Down)|Home|End|Page(Up|Down))$/
    function finishSelection(event) {
      const active = source.ownerDocument.activeElement
      const range = source.ownerDocument.getSelection()
      let text = '', rect
      if (source.contains(active) && active.matches('.jr-cell-input')) {
        text = active.value.slice(active.selectionStart, active.selectionEnd)
        rect = active.getBoundingClientRect()
      } else if (range && !range.isCollapsed) {
        if (source.contains(range.anchorNode) && source.contains(range.focusNode)) {
          text = range.toString()
          const edge = source.ownerDocument.createRange()
          edge.setStart(range.focusNode, range.focusOffset)
          edge.collapse(true)
          rect = edge.getBoundingClientRect()
          if (!rect.height) rect = range.getRangeAt(0).getBoundingClientRect()
        }
      } else if (view.hasFocus) {
        const { from, to, head } = view.state.selection.main
        text = view.state.sliceDoc(from, to)
        if (text) rect = view.coordsAtPos(head)
      }
      latest.current.selectionChanged(text)
      latest.current.selectionFinished(text.trim() ? text : '')
      if (!text.trim() || text.length > excerptLimit || !rect) {
        setBubble(null)
        return
      }
      const frame = source.parentElement.getBoundingClientRect()
      const above = rect.top > Math.max(0, frame.top) + 38
      const x = event.type === 'pointerup' ? event.clientX : rect.left
      setBubble({
        text, above,
        left: Math.max(2, Math.min(frame.width - 104, x - frame.left - 48)),
        top: (above ? rect.top - 5 : rect.bottom + 5) - frame.top,
      })
    }
    const pointerDown = (event) => {
      if (event.isPrimary && event.button === 0) pointerId = event.pointerId
    }
    const pointerUp = (event) => {
      if (event.pointerId !== pointerId) return
      pointerId = null
      finishSelection(event)
    }
    const pointerCancel = () => { pointerId = null }
    const keyDown = (event) => {
      if (event.shiftKey && navigationKey.test(event.key)) extending = true
    }
    const keyUp = (event) => {
      if ((extending && event.key === 'Shift') || (!event.shiftKey && navigationKey.test(event.key)) ||
          ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a')) {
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
    document.addEventListener('pointerdown', dismissOutside, true)
    document.addEventListener('keydown', escape, true)
    document.addEventListener('scroll', hideBubble, true)
    window.addEventListener('resize', hideBubble)
    source.addEventListener('pointerdown', pointerDown, true)
    window.addEventListener('pointerup', pointerUp, true)
    window.addEventListener('pointercancel', pointerCancel, true)
    source.addEventListener('keydown', keyDown, true)
    source.addEventListener('keyup', keyUp, true)
    const flush = () => buffer.flush()
    const visibility = () => {
      if (document.hidden) flush()
    }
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
      buffer.composing = false
      buffer.flush()
      view.destroy()
      editor.current = null
    }
  }, [buffer])

  const linkSignature = JSON.stringify(journal.links)
  useLayoutEffect(() => {
    editor.current.dispatch({ effects: journalLinksChanged.of(null) })
  }, [linkSignature])

  // Applying a disk update must never feed back into the autosave queue or remount a focused editor.
  useLayoutEffect(() => {
    const view = editor.current
    if (view.state.sliceDoc() === buffer.text || view.composing) return
    handling.current = true
    try {
      const before = view.state.doc,
        after = view.state.toText(buffer.text)
      let start = 0
      const a = before.toString(),
        b = after.toString()
      while (start < a.length && start < b.length && a[start] === b[start]) start++
      let last = a.length,
        end = b.length
      while (last > start && end > start && a[last - 1] === b[end - 1]) {
        last--
        end--
      }
      view.dispatch({
        changes: { from: start, to: last, insert: after.slice(start, end) },
        annotations: Transaction.addToHistory.of(false),
      })
    } finally {
      handling.current = false
    }
  }, [buffer, buffer.text])

  useLayoutEffect(() => {
    if (!intent || consumed.current === intent || intent.id !== buffer.id) return
    consumed.current = intent
    const view = editor.current
    if (intent.kind === 'append') insertAtEnd(view, intent.text)
    else if (intent.kind === 'end' || intent.heading) jumpTo(view, intent.heading)
  }, [buffer, intent])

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
    const view = editor.current
    if (suggestion.proposalId) buffer.proposalId = suggestion.proposalId
    if (suggestion.mode === 'edit') {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: suggestion.text },
        userEvent: 'input',
      })
      view.focus()
    } else insertAtEnd(view, suggestion.text)
    dismiss(true)
    buffer.flush()
  }
  return (
    <div className="jr-writing">
      <div className="jr-editorbar">
        <div role="group" aria-label="Markdown 格式" className="jr-format">
          {Object.entries(descriptions).map(([kind, [label, shortcut]]) => (
            <button
              key={kind}
              aria-label={label}
              title={label + ' (' + shortcut + ')'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => format(editor.current, kind)}
            >
              {kind === 'bold' ? <b>B</b> : kind === 'italic' ? <i>I</i> : <span aria-hidden="true">↗</span>}
            </button>
          ))}
        </div>
        {children}
        <span role="status" aria-live="polite" className="jr-save-state" data-pending={buffer.dirty || buffer.sending}>
          {status}
        </span>
      </div>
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
      <div className="jr-source" ref={host} />
      {bubble && !quoteAdded && <button type="button" className="jr-quote-bubble" data-above={bubble.above}
        style={{ left: bubble.left, top: bubble.top }}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => { appendQuote(bubble.text); setBubble(null) }}>追加到 Chat</button>}
    </div>
  )
}
