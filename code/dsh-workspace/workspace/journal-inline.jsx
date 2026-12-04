import { StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, WidgetType } from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import { journalBlocks, journalBlockHTML } from './markdown.jsx'

export const sourceFocus = StateEffect.define()
export const journalLinksChanged = StateEffect.define()
const mounted = new WeakMap()

// Ranges use offsets in the original row, so changing a cell preserves its neighbors,
// alignment row, padding and escaped pipes. Missing trailing cells are legal GFM.
function cellRange(row, column) {
  let start = row.search(/\S/)
  if (start < 0) start = 0
  if (row[start] === '|') start++
  const end = row.trimEnd().length
  const spans = []
  let last = start
  for (let i = start; i < end; i++) {
    if (row[i] === '|' && row[i - 1] !== '\\') {
      spans.push([last, i])
      last = i + 1
    }
  }
  if (last < end || row[end - 1] !== '|') spans.push([last, end])
  if (!spans[column]) {
    const trailing = last === end && row[end - 1] === '|'
    return {
      from: end,
      to: end,
      prefix: (trailing ? ' ' : ' | ') + ' | '.repeat(column - spans.length),
      suffix: trailing ? ' |' : '',
    }
  }
  const [left, right] = spans[column],
    value = row.slice(left, right)
  const from = left + value.match(/^\s*/)[0].length
  return { from, to: Math.max(from, right - value.match(/\s*$/)[0].length), prefix: '', suffix: '' }
}

function cellSource(view, dom, cell) {
  const row = cell.closest('tr')
  const localLine = Number(row.dataset.journalLine)
  if (!localLine) return null
  const first = view.state.doc.lineAt(view.posAtDOM(dom)).number
  const line = view.state.doc.line(first + localLine - 1)
  const span = cellRange(line.text, cell.cellIndex)
  return { ...span, from: line.from + span.from, to: line.from + span.to }
}

function editCell(view, dom, cell, event) {
  const existing = cell.querySelector('input')
  if (existing) {
    existing.focus()
    return
  }
  const span = cellSource(view, dom, cell)
  if (!span) return
  const input = document.createElement('input')
  input.className = 'jr-cell-input'
  input.setAttribute('aria-label', '表格单元格')
  input.value = view.state.doc.sliceString(span.from, span.to)
  let from = span.from - view.posAtDOM(dom),
    to = span.to - view.posAtDOM(dom)
  let prefix = span.prefix,
    suffix = span.suffix
  const caret = event ? hitOffset(cell, event, input.value) : null
  cell.replaceChildren(input)
  const api = mounted.get(dom).api
  input.oncompositionstart = () => {
    api.buffer.composing = true
  }
  input.oncompositionend = () => {
    api.buffer.composing = false
    api.buffer.schedule()
  }
  input.oninput = () => {
    const base = view.posAtDOM(dom)
    const value = input.value.replace(/(?<!\\)\|/g, '\\|')
    const insert = prefix + value + suffix
    if (view.state.doc.sliceString(base + from, base + to) === insert) return
    // Keep the field and its IME alive. Track the range we wrote, including any
    // whitespace the user is typing, separately from the original table padding.
    dom.pendingSource = mounted.get(dom).source.slice(0, from) + insert + mounted.get(dom).source.slice(to)
    view.dispatch({
      changes: { from: base + from, to: base + to, insert },
      effects: sourceFocus.of(false),
      userEvent: 'input.type',
    })
    from += prefix.length
    to = from + value.length
    prefix = suffix = ''
  }
  input.onselect = () =>
    api.latest.current.selectionChanged(input.value.slice(input.selectionStart, input.selectionEnd))
  input.onblur = () => {
    api.buffer.composing = false
    api.buffer.flush()
    if (!dom.isConnected || !cell.contains(input)) return
    const tmp = document.createElement('div')
    tmp.innerHTML = mounted.get(dom).html()
    const rows = dom.querySelectorAll('tr'),
      index = Array.from(rows).indexOf(cell.parentElement)
    const current = tmp.querySelectorAll('tr')[index]?.cells[cell.cellIndex]
    if (current) cell.replaceChildren(...Array.from(current.childNodes))
  }
  input.onkeydown = (e) => {
    if (e.isComposing || e.keyCode === 229) return
    if (e.key === 'Tab') {
      const cells = Array.from(dom.querySelectorAll('th,td')),
        next = cells[cells.indexOf(cell) + (e.shiftKey ? -1 : 1)]
      if (!next) return
      e.preventDefault()
      input.blur()
      editCell(view, dom, next)
    } else if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault()
      input.blur()
      cell.tabIndex = -1
      cell.focus({ preventScroll: true })
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      api.buffer.flush()
    }
  }
  input.focus({ preventScroll: true })
  if (caret === null) input.select()
  else input.setSelectionRange(caret, caret)
}

// Translate a hit on formatted text to its Markdown offset. Repeated words in the
// same paragraph are matched in DOM order, including nested emphasis and links.
function hitOffset(dom, event, source) {
  const document = dom.ownerDocument
  const caret = document.caretPositionFromPoint?.(event.clientX, event.clientY)
  const range = !caret && document.caretRangeFromPoint?.(event.clientX, event.clientY)
  const node = caret?.offsetNode || range?.startContainer
  const offset = caret?.offset ?? range?.startOffset ?? 0
  const containing = event.target.closest('[data-journal-line]')
  const part = containing && dom.contains(containing) ? containing : dom
  const startLine = Number(part.dataset.journalLine || 1)
  let pos = 0
  for (let line = 1; line < startLine; line++) pos = source.indexOf('\n', pos) + 1
  const start = pos
  const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT)
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (!text.nodeValue.trim() && text !== node) continue
    const at = source.indexOf(text.nodeValue, pos)
    if (at < 0) continue
    if (text === node) return Math.min(source.length, at + offset)
    pos = at + text.nodeValue.length
  }
  return start
}

class RenderedBlock extends WidgetType {
  constructor(kind, source, api, refs, signature, ordinal) {
    super()
    Object.assign(this, { kind, source, api, refs, signature, ordinal })
  }
  eq(other) {
    return (
      this.kind === other.kind &&
      this.ordinal === other.ordinal &&
      this.source === other.source &&
      this.signature === other.signature
    )
  }
  html() {
    return journalBlockHTML(this.source, this.kind, this.api.latest.current.journal, this.refs, this.ordinal)
  }
  updateDOM(dom) {
    if (this.kind !== 'table_open' || !dom.querySelector('.jr-cell-input')) return false
    const old = mounted.get(dom)
    if (this.source !== dom.pendingSource && this.source !== old.source) return false
    mounted.set(dom, this)
    dom.pendingSource = null
    return true
  }
  toDOM(view) {
    const dom = document.createElement('div')
    dom.className = 'jr-md-block lw-md'
    // Let a drag focus the rendered block. Focusing the surrounding editable
    // content swaps its DOM for Markdown source in the middle of the selection.
    dom.tabIndex = -1
    dom.dataset.kind = this.kind
    dom.innerHTML = this.html()
    mounted.set(dom, this)
    if (this.kind === 'table_open') {
      const first = dom.querySelector('th,td')
      if (first) first.tabIndex = 0
      dom.onkeydown = (e) => {
        if ((e.key === 'Enter' || e.key === 'F2') && e.target.matches('th,td')) {
          e.preventDefault()
          editCell(view, dom, e.target)
        }
      }
    }
    dom.addEventListener('load', () => view.requestMeasure(), true)
    let pointer
    dom.onpointerdown = (e) => {
      pointer = { x: e.clientX, y: e.clientY }
    }
    dom.onclick = (e) => {
      if (e.target.closest('input')) return
      const block = mounted.get(dom),
        api = block.api.latest.current
      const selected = dom.ownerDocument.getSelection()?.toString()
      if (pointer && Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) > 5 && selected) {
        api.selectionChanged(selected)
        return
      }
      const anchor = e.target.closest('a')
      if (anchor && !e.altKey) {
        if (anchor.dataset.journalRef) {
          e.preventDefault()
          api.journal.open(api.journal.links[anchor.dataset.journalRef])
        }
        return
      }
      const cell = e.target.closest('td,th')
      if (cell && block.kind === 'table_open' && !e.altKey) {
        editCell(view, dom, cell, e)
        return
      }
      e.preventDefault()
      const pos = view.posAtDOM(dom) + hitOffset(dom, e, block.source)
      view.focus()
      view.dispatch({ selection: { anchor: pos }, effects: sourceFocus.of(true) })
    }
    return dom
  }
}

class ActiveImage extends WidgetType {
  constructor(src, alt) {
    super()
    this.src = src
    this.alt = alt
  }
  eq(other) {
    return other.src === this.src && other.alt === this.alt
  }
  toDOM(view) {
    const dom = document.createElement('div'),
      img = document.createElement('img')
    dom.className = 'jr-active-image'
    img.alt = this.alt
    img.referrerPolicy = 'no-referrer'
    img.onload = () => view.requestMeasure()
    img.src = this.src
    dom.append(img)
    return dom
  }
}

function decorateEditingBlock(state, first, last, block, api, ranges) {
  const selection = state.selection.main
  if (!selection.empty) return
  const cursor = selection.head
  syntaxTree(state).iterate({
    from: first.from,
    to: last.to,
    enter(node) {
      const parent = node.node.parent
      if (!parent) return
      const isMarker =
        node.name === 'EmphasisMark' ||
        node.name === 'StrikethroughMark' ||
        (node.name === 'CodeMark' && parent.name === 'InlineCode')
      if (isMarker && (cursor < parent.from || cursor >= parent.to)) {
        ranges.push(Decoration.replace({}).range(node.from, node.to))
      }
      if (node.name === 'HeaderMark' && cursor > node.to + 1) {
        const end = node.to + (state.doc.sliceString(node.to, node.to + 1) === ' ' ? 1 : 0)
        ranges.push(Decoration.replace({}).range(node.from, end))
      }
    },
  })
  // Keep a standalone illustration visible even when its source line is active.
  if (block.kind !== 'paragraph_open' || first.number !== last.number) return
  const match =
    /^\s*!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]\s*$|^\s*!\[([^\]]*)\]\((?:<([^>]+)>|([^\s)]+))\)\s*$/.exec(
      first.text,
    )
  if (!match) return
  const raw = match[1] || match[4] || match[5],
    journal = api.latest.current.journal
  const link = journal.links[raw] || journal.links[encodeURI(raw)]
  const src = link?.image ? journal.asset(link.id) : /^https?:\/\//i.test(raw) ? raw : null
  if (src)
    ranges.push(
      Decoration.widget({
        widget: new ActiveImage(src, match[2] || match[3] || raw),
        block: true,
        side: 1,
      }).range(last.to),
    )
}

function layout(state, parsed, focused, api, signature) {
  const ranges = []
  for (const block of parsed.blocks) {
    const first = state.doc.line(block.start + 1)
    let last = state.doc.line(Math.min(block.end, state.doc.lines))
    while (last.number > first.number && !last.text.trim()) last = state.doc.line(last.number - 1)
    if (last.to <= first.from) continue
    if (focused && state.selection.ranges.some((r) => r.to >= first.from && r.from <= last.to)) {
      decorateEditingBlock(state, first, last, block, api, ranges)
      continue
    }
    const widget = new RenderedBlock(
      block.kind,
      state.doc.sliceString(first.from, last.to),
      api,
      parsed.references,
      signature,
      block.ordinal,
    )
    ranges.push(Decoration.replace({ widget, block: true, inclusive: true }).range(first.from, last.to))
  }
  return Decoration.set(ranges, true)
}

export function inlineMarkdown(api) {
  const field = StateField.define({
    create(state) {
      const parsed = journalBlocks(state.doc.toString())
      const signature = JSON.stringify([parsed.references, api.latest.current.journal.links])
      return { parsed, signature, focused: false, decorations: layout(state, parsed, false, api, signature) }
    },
    update(old, tr) {
      let focused = old.focused,
        linksChanged = false
      for (const effect of tr.effects) {
        if (effect.is(sourceFocus)) focused = effect.value
        if (effect.is(journalLinksChanged)) linksChanged = true
      }
      if (!tr.docChanged && !linksChanged && focused === old.focused && !tr.selection) return old
      const parsed = tr.docChanged ? journalBlocks(tr.state.doc.toString()) : old.parsed
      const signature =
        linksChanged || tr.docChanged
          ? JSON.stringify([parsed.references, api.latest.current.journal.links])
          : old.signature
      const decorations = layout(tr.state, parsed, focused, api, signature)
      return { parsed, signature, focused, decorations }
    },
    provide: (f) => EditorView.decorations.from(f, (s) => s.decorations),
  })
  return [
    field,
    EditorView.focusChangeEffect.of((_state, focus) =>
      sourceFocus.of(focus && !document.activeElement?.closest('.jr-cell-input')),
    ),
  ]
}
