import { Compartment, EditorSelection, EditorState, Transaction } from '@codemirror/state'
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
} from '@codemirror/view'
import {
  copyLineDown,
  copyLineUp,
  cursorMatchingBracket,
  defaultKeymap,
  deleteLine,
  history,
  historyKeymap,
  indentLess,
  indentMore,
  indentWithTab,
  insertBlankLine,
  moveLineDown,
  moveLineUp,
  toggleBlockComment,
  toggleComment,
} from '@codemirror/commands'
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import {
  SearchQuery,
  closeSearchPanel,
  findNext,
  findPrevious,
  highlightSelectionMatches,
  openSearchPanel,
  replaceAll,
  replaceNext,
  search,
  setSearchQuery,
} from '@codemirror/search'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import {
  HighlightStyle,
  LanguageSupport,
  StreamLanguage,
  bracketMatching,
  codeFolding,
  foldGutter,
  foldKeymap,
  indentUnit,
  syntaxHighlighting,
} from '@codemirror/language'
import { python } from '@codemirror/lang-python'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { yaml } from '@codemirror/lang-yaml'
import { sql } from '@codemirror/lang-sql'
import { cpp } from '@codemirror/lang-cpp'
import { rust } from '@codemirror/lang-rust'
import { go } from '@codemirror/lang-go'
import { html } from '@codemirror/lang-html'
import { css as cssLang } from '@codemirror/lang-css'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import { tags } from '@lezer/highlight'

export const langCompartment = new Compartment()
export const indentCompartment = new Compartment()
export const gutterCompartment = new Compartment()
export const wrapCompartment = new Compartment()
export const placeholderCompartment = new Compartment()

export const scratchHighlight = HighlightStyle.define([
  { tag: tags.heading1, class: 'sp-tok-h1' },
  { tag: tags.heading2, class: 'sp-tok-h2' },
  { tag: [tags.heading3, tags.heading4, tags.heading5, tags.heading6], class: 'sp-tok-heading' },
  { tag: tags.strong, fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], class: 'sp-tok-keyword' },
  { tag: [tags.string, tags.special(tags.string)], class: 'sp-tok-string' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], class: 'sp-tok-number' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], class: 'sp-tok-comment' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], class: 'sp-tok-fn' },
  { tag: [tags.typeName, tags.className, tags.namespace], class: 'sp-tok-type' },
  { tag: [tags.url, tags.link], class: 'sp-tok-link' },
  { tag: tags.monospace, class: 'sp-tok-code' },
  { tag: [tags.processingInstruction, tags.meta, tags.contentSeparator], class: 'sp-tok-mark' },
  { tag: tags.quote, class: 'sp-tok-quote' },
])

const markdownCloseBrackets = markdownLanguage.data.of({
  closeBrackets: { brackets: ['(', '[', '{', "'", '"', '`'] },
})

export function languageExtension(langId) {
  switch (langId) {
    case 'plaintext':
      return []
    case 'python':
      return python()
    case 'javascript':
      return javascript({ jsx: true })
    case 'typescript':
      return javascript({ typescript: true, jsx: true })
    case 'json':
      return json()
    case 'yaml':
      return yaml()
    case 'shell':
      return new LanguageSupport(StreamLanguage.define(shell))
    case 'sql':
      return sql()
    case 'cpp':
      return cpp()
    case 'rust':
      return rust()
    case 'go':
      return go()
    case 'html':
      return html()
    case 'css':
      return cssLang()
    case 'latex':
      return new LanguageSupport(StreamLanguage.define(stex))
    case 'markdown':
    default:
      return [markdown({ base: markdownLanguage, completeHTMLTags: false }), markdownCloseBrackets]
  }
}

export function indentUnitForLanguage(langId) {
  switch (langId) {
    case 'python':
    case 'rust':
    case 'cpp':
    case 'sql':
      return indentUnit.of('    ')
    default:
      return indentUnit.of('  ')
  }
}

export function createScratchFoldGutter() {
  return foldGutter({
    markerDOM(open) {
      const span = document.createElement('span')
      span.className = 'sp-fold-marker ' + (open ? 'is-open' : 'is-closed')
      span.setAttribute('aria-hidden', 'true')
      span.title = open ? '折叠此区域 (⌘⌥[)' : '展开此区域 (⌘⌥])'
      span.textContent = open ? '▾' : '▸'
      return span
    },
  })
}

export function createGutterExtensions(showLineNumbers) {
  if (!showLineNumbers) return []
  return [lineNumbers(), highlightActiveLineGutter(), createScratchFoldGutter()]
}

export function createWrapExtension(wordWrap) {
  return wordWrap ? EditorView.lineWrapping : []
}

// ── P0.2: VS Code-aligned Line & Formatting Commands ────────────────────────

/**
 * VS Code ⌘L: Select the current line including its trailing newline;
 * repeated invocations expand the selection line by line downward.
 */
export function vsSelectLine({ state, dispatch }) {
  const { doc } = state
  const sel = state.selection.main
  const startLine = doc.lineAt(sel.from)

  let targetLine
  if (sel.empty) {
    targetLine = startLine
  } else {
    const endLine = doc.lineAt(sel.to)
    if (sel.from === startLine.from && sel.to === endLine.from && sel.to > sel.from) {
      // Selection already terminates at the start of endLine: expand to include endLine too.
      targetLine = endLine
    } else if (sel.to === doc.length && sel.from === startLine.from) {
      // Already covering through EOF.
      return true
    } else {
      targetLine = endLine
    }
  }

  const nextTo =
    targetLine.number < doc.lines ? doc.line(targetLine.number + 1).from : doc.length

  dispatch(
    state.update({
      selection: EditorSelection.single(startLine.from, nextTo),
      scrollIntoView: true,
      userEvent: 'select',
    }),
  )
  return true
}

/**
 * VS Code ⌘⇧Enter: Insert a blank line directly above the current line,
 * preserving the current line's leading indentation without splitting text.
 */
export function insertBlankLineAbove({ state, dispatch }) {
  if (state.readOnly) return false
  const sel = state.selection.main
  const line = state.doc.lineAt(sel.from)
  const indent = /^[ \t]*/.exec(line.text)?.[0] || ''
  const insert = indent + state.lineBreak
  dispatch(
    state.update({
      changes: { from: line.from, insert },
      selection: EditorSelection.cursor(line.from + indent.length),
      scrollIntoView: true,
      userEvent: 'input',
    }),
  )
  return true
}

export function writeTextToClipboard(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => fallbackCopyText(text))
    return true
  }
  return fallbackCopyText(text)
}

function fallbackCopyText(text) {
  if (typeof document === 'undefined') return false
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    ta.style.pointerEvents = 'none'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand?.('copy') ?? false
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

/**
 * VS Code empty-selection ⌘C: Copy the entire current line (including newline).
 * Returns false when text is selected so native clipboard copy runs untouched.
 */
export function copyWholeLineIfEmpty(target, clipboardState, copyFn = writeTextToClipboard) {
  const { state } = target
  const sel = state.selection.main
  if (!sel.empty) return false
  const line = state.doc.lineAt(sel.head)
  const text = line.text + state.lineBreak
  if (clipboardState) clipboardState.lastWholeLine = text
  copyFn(text)
  return true
}

/**
 * VS Code empty-selection ⌘X: Cut the entire current line (including its line break).
 * Returns false when text is selected so native clipboard cut runs untouched.
 */
export function cutWholeLineIfEmpty(target, clipboardState, copyFn = writeTextToClipboard) {
  const { state, dispatch } = target
  if (state.readOnly) return false
  const sel = state.selection.main
  if (!sel.empty) return false
  const line = state.doc.lineAt(sel.head)
  const text = line.text + state.lineBreak
  if (clipboardState) clipboardState.lastWholeLine = text
  copyFn(text)

  const col = sel.head - line.from
  const lbLen = state.lineBreak.length
  let from = line.from
  let to = line.to
  let nextAnchor = line.from

  if (line.number < state.doc.lines) {
    to = line.to + lbLen
    const nextLine = state.doc.line(line.number + 1)
    nextAnchor = line.from + Math.min(col, nextLine.length)
  } else if (line.number > 1) {
    from = line.from - lbLen
    const prevLine = state.doc.line(line.number - 1)
    nextAnchor = prevLine.from + Math.min(col, prevLine.length)
  } else {
    nextAnchor = 0
  }

  dispatch(
    state.update({
      changes: { from, to, insert: '' },
      selection: EditorSelection.cursor(nextAnchor),
      scrollIntoView: true,
      userEvent: 'delete.cut',
    }),
  )
  return true
}

/**
 * VS Code whole-line paste: When pasting text that came from an empty-selection ⌘C / ⌘X
 * into a collapsed cursor, insert it as a full line directly above the current line.
 */
export function pasteWholeLineAbove(target, pastedText, clipboardState) {
  const { state, dispatch } = target
  if (state.readOnly || !pastedText || !clipboardState?.lastWholeLine) return false
  if (pastedText !== clipboardState.lastWholeLine) return false
  const sel = state.selection.main
  if (!sel.empty) return false
  const line = state.doc.lineAt(sel.head)
  const col = sel.head - line.from
  const insert = pastedText.replace(/\r?\n/g, state.lineBreak)
  dispatch(
    state.update({
      changes: { from: line.from, insert },
      selection: EditorSelection.cursor(line.from + insert.length + col),
      scrollIntoView: true,
      userEvent: 'input.paste',
    }),
  )
  return true
}

/**
 * Toggle Markdown wrapping for bold / italic / link in source mode.
 * Bold & italic unwrap cleanly if the selection is already wrapped.
 */
export function formatSourceWrap(view, kind) {
  const { state } = view
  const { from, to } = state.selection.main
  const selected = state.sliceDoc(from, to)

  if (kind === 'bold' || kind === 'italic') {
    const marker = kind === 'bold' ? '**' : '*'
    const mLen = marker.length
    const before = state.sliceDoc(Math.max(0, from - mLen), from)
    const after = state.sliceDoc(to, Math.min(state.doc.length, to + mLen))
    if (before === marker && after === marker && (kind === 'bold' || (state.sliceDoc(Math.max(0, from - 2), from) !== '**' && state.sliceDoc(to, Math.min(state.doc.length, to + 2)) !== '**'))) {
      view.dispatch({
        changes: [
          { from: from - mLen, to: from, insert: '' },
          { from: to, to: to + mLen, insert: '' },
        ],
        selection: { anchor: from - mLen, head: to - mLen },
        userEvent: 'input',
      })
      return true
    }
    const placeholder = kind === 'bold' ? '加粗文本' : '斜体文本'
    const inner = selected || placeholder
    view.dispatch({
      changes: { from, to, insert: marker + inner + marker },
      selection: { anchor: from + mLen, head: from + mLen + inner.length },
      userEvent: 'input',
    })
    return true
  }

  const label = selected || '链接文字'
  const insert = `[${label}](https://)`
  const anchor = selected ? from + selected.length + 3 : from + 1
  const head = selected ? from + insert.length - 1 : from + 1 + label.length
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor, head },
    userEvent: 'input',
  })
  return true
}

// ── P0.4: Selection Wrapping for Markdown / Quote Delimiters ────────────────

const EXTRA_WRAP_PAIRS = Object.freeze({
  '*': '*',
  _: '_',
  '~': '~',
  '`': '`',
})

/**
 * Wrap non-empty selection when typing Markdown emphasis/code delimiters (*, _, ~, `).
 * Standard brackets/quotes ((, [, {, ", ') are wrapped by @codemirror/autocomplete closeBrackets().
 */
export function wrapSelectionWithDelimiter(state, insertText) {
  if (state.readOnly || insertText.length !== 1) return null
  const close = EXTRA_WRAP_PAIRS[insertText]
  if (!close) return null
  const sel = state.selection.main
  if (sel.empty) return null
  const selected = state.sliceDoc(sel.from, sel.to)
  return state.update({
    changes: { from: sel.from, to: sel.to, insert: insertText + selected + close },
    selection: EditorSelection.range(sel.from + 1, sel.to + 1),
    scrollIntoView: true,
    userEvent: 'input.type',
  })
}

export function selectionWrapExtension() {
  return EditorView.inputHandler.of((view, from, to, insert) => {
    if (view.compositionStarted || view.composing || view.state.readOnly) return false
    const sel = view.state.selection.main
    if (sel.empty || from !== sel.from || to !== sel.to) return false
    const tr = wrapSelectionWithDelimiter(view.state, insert)
    if (!tr) return false
    view.dispatch(tr)
    return true
  })
}

// ── P0.3: Search & Replace + Go to Line Utilities ───────────────────────────

export function createHiddenSearchExtension() {
  return search({
    createPanel() {
      const dom = document.createElement('div')
      dom.style.display = 'none'
      dom.setAttribute('aria-hidden', 'true')
      return { dom }
    },
    scrollToMatch(range) {
      return EditorView.scrollIntoView(range, { y: 'center' })
    },
  })
}

export function buildSearchQuery({
  search: searchText = '',
  replace = '',
  caseSensitive = false,
  wholeWord = false,
  regexp = false,
} = {}) {
  return new SearchQuery({
    search: searchText,
    replace,
    caseSensitive: Boolean(caseSensitive),
    wholeWord: Boolean(wholeWord),
    regexp: Boolean(regexp),
    literal: !regexp,
  })
}

export function computeSearchStats(state, query, maxCount = 2000) {
  if (!query || !query.search) {
    return { total: 0, current: 0, valid: true, capped: false }
  }
  if (!query.valid) {
    return { total: 0, current: 0, valid: false, capped: false }
  }
  const sel = state.selection.main
  let total = 0
  let current = 0
  let capped = false
  try {
    const cursor = query.getCursor(state)
    let step = cursor.next()
    while (!step.done) {
      total += 1
      if (step.value.from === sel.from && step.value.to === sel.to) {
        current = total
      }
      if (total >= maxCount) {
        capped = true
        break
      }
      step = cursor.next()
    }
  } catch {
    return { total: 0, current: 0, valid: false, capped: false }
  }
  return { total, current, valid: true, capped }
}

export function applySearchQueryToView(view, query, { jumpFromAnchor = null } = {}) {
  if (!view) return { total: 0, current: 0, valid: true, capped: false }
  openSearchPanel(view)
  view.dispatch({ effects: setSearchQuery.of(query) })

  if (jumpFromAnchor !== null && query.search && query.valid) {
    const startPos = Math.max(0, Math.min(jumpFromAnchor, view.state.doc.length))
    let target = null
    try {
      const fromAnchor = query.getCursor(view.state, startPos)
      const first = fromAnchor.next()
      if (!first.done) {
        target = first.value
      } else {
        const fromStart = query.getCursor(view.state, 0, startPos)
        const wrapped = fromStart.next()
        if (!wrapped.done) target = wrapped.value
      }
    } catch {
      target = null
    }
    if (target) {
      view.dispatch({
        selection: EditorSelection.single(target.from, target.to),
        effects: EditorView.scrollIntoView(EditorSelection.range(target.from, target.to), { y: 'center' }),
        userEvent: 'select.search',
      })
    }
  }

  return computeSearchStats(view.state, query)
}

export function clearSearchInView(view) {
  if (!view) return
  view.dispatch({ effects: setSearchQuery.of(buildSearchQuery({ search: '' })) })
  closeSearchPanel(view)
}

export function runSearchCommand(view, kind, query) {
  if (!view || !query?.search || !query.valid) return { total: 0, current: 0, valid: Boolean(query?.valid ?? true), capped: false }
  openSearchPanel(view)
  view.dispatch({ effects: setSearchQuery.of(query) })
  if (kind === 'next') findNext(view)
  else if (kind === 'prev') findPrevious(view)
  else if (kind === 'replace') replaceNext(view)
  else if (kind === 'replaceAll') replaceAll(view)
  return computeSearchStats(view.state, query)
}

/**
 * Parse Go-to-Line input supporting:
 * - "42" / ":42" (line)
 * - "42:10" / "42,10" (line and column)
 * - "+10" / "-5" (relative offset from currentLine)
 * - "50%" (percentage of document)
 */
export function parseGoToLineInput(raw, currentLine = 1, totalLines = 1) {
  const safeTotal = Math.max(1, Number(totalLines) || 1)
  const safeCurrent = Math.max(1, Math.min(safeTotal, Number(currentLine) || 1))
  const text = String(raw ?? '').trim().replace(/^:/, '')
  if (!text) return { valid: false }

  const match = /^([+-]?\d+)(%?)(?:[:,\s]+(\d+))?$/.exec(text)
  if (!match) return { valid: false }

  const rawNum = match[1]
  const isPercent = Boolean(match[2])
  const rawCol = match[3]

  let line
  if (isPercent) {
    const pct = Math.max(0, Math.min(100, Number(rawNum)))
    line = Math.max(1, Math.min(safeTotal, Math.round((safeTotal * pct) / 100) || 1))
  } else if (rawNum.startsWith('+') || rawNum.startsWith('-')) {
    line = Math.max(1, Math.min(safeTotal, safeCurrent + Number(rawNum)))
  } else {
    line = Math.max(1, Math.min(safeTotal, Number(rawNum)))
  }

  const col = rawCol ? Math.max(1, Number(rawCol)) : 1
  return { valid: true, line, col }
}

export function applyGoToLine(target, lineNum, colNum = 1) {
  const { state, dispatch } = target
  const clampedLine = Math.max(1, Math.min(state.doc.lines, Number(lineNum) || 1))
  const line = state.doc.line(clampedLine)
  const clampedCol = Math.max(1, Math.min(line.length + 1, Number(colNum) || 1))
  const pos = line.from + (clampedCol - 1)
  dispatch(
    state.update({
      selection: EditorSelection.cursor(pos),
      effects: EditorView.scrollIntoView(pos, { y: 'center' }),
      userEvent: 'select',
    }),
  )
  return { line: clampedLine, col: clampedCol, pos }
}

// ── External Diff Sync & Per-Tab State Cache ────────────────────────────────

/**
 * Apply external text updates using minimal prefix/suffix diff without polluting undo history.
 */
export function syncExternalContent(view, nextText) {
  const current = view.state.sliceDoc()
  if (nextText === current) return false
  let start = 0
  while (start < current.length && start < nextText.length && current[start] === nextText[start]) {
    start += 1
  }
  let prevEnd = current.length
  let nextEnd = nextText.length
  while (prevEnd > start && nextEnd > start && current[prevEnd - 1] === nextText[nextEnd - 1]) {
    prevEnd -= 1
    nextEnd -= 1
  }
  view.dispatch({
    changes: { from: start, to: prevEnd, insert: nextText.slice(start, nextEnd) },
    annotations: Transaction.addToHistory.of(false),
  })
  return true
}

export class ScratchTabStateCache {
  constructor(maxEntries = 32) {
    this._map = new Map()
    this._max = maxEntries
  }

  save(pageId, view) {
    if (!pageId || !view) return
    const entry = {
      state: view.state,
      scrollTop: view.scrollDOM?.scrollTop ?? 0,
      scrollLeft: view.scrollDOM?.scrollLeft ?? 0,
    }
    this._map.delete(pageId)
    this._map.set(pageId, entry)
    while (this._map.size > this._max) {
      const oldest = this._map.keys().next().value
      this._map.delete(oldest)
    }
  }

  get(pageId) {
    if (!pageId) return null
    return this._map.get(pageId) || null
  }

  delete(pageId) {
    if (!pageId) return
    this._map.delete(pageId)
  }

  clear() {
    this._map.clear()
  }
}

// ── Complete EditorState Builder for ScratchCodeEditor ──────────────────────

export function createScratchEditorExtensions({
  language = 'markdown',
  showLineNumbers = true,
  wordWrap = true,
  placeholderText = '',
  clipboardState,
  callbacksRef,
  applyingRef,
} = {}) {
  return [
    gutterCompartment.of(createGutterExtensions(showLineNumbers)),
    codeFolding(),
    drawSelection({ cursorBlinkRate: 1000 }),
    dropCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    wrapCompartment.of(createWrapExtension(wordWrap)),
    EditorView.contentAttributes.of({
      role: 'textbox',
      'aria-label': '随手记编辑器',
      spellcheck: 'false',
      autocapitalize: 'off',
    }),
    langCompartment.of(languageExtension(language)),
    indentCompartment.of(indentUnitForLanguage(language)),
    syntaxHighlighting(scratchHighlight),
    bracketMatching(),
    closeBrackets(),
    selectionWrapExtension(),
    createHiddenSearchExtension(),
    history(),
    placeholderCompartment.of(
      cmPlaceholder(
        placeholderText || '直接开始记录… 自动热退出保存（⌘F 查找 · ⌃G 跳行 · ⌥Z 换行 · ⌘N 新建）',
      ),
    ),
    keymap.of([
      {
        key: 'Mod-s',
        run: () => {
          callbacksRef?.current?.onSaveNow?.()
          return true
        },
      },
      // Find & Replace + Go to Line (P0.3)
      {
        key: 'Mod-f',
        run: (v) => {
          callbacksRef?.current?.onOpenFind?.(v, false)
          return true
        },
      },
      {
        key: 'Ctrl-h',
        mac: 'Cmd-Alt-f',
        run: (v) => {
          callbacksRef?.current?.onOpenFind?.(v, true)
          return true
        },
      },
      {
        key: 'F3',
        mac: 'Cmd-g',
        run: (v) => {
          callbacksRef?.current?.onFindStep?.(v, 'next')
          return true
        },
      },
      {
        key: 'Shift-F3',
        mac: 'Cmd-Shift-g',
        run: (v) => {
          callbacksRef?.current?.onFindStep?.(v, 'prev')
          return true
        },
      },
      {
        key: 'Ctrl-g',
        mac: 'Ctrl-g',
        run: () => {
          callbacksRef?.current?.onOpenGoToLine?.()
          return true
        },
      },
      // Soft Word Wrap toggle (P0.4)
      {
        key: 'Alt-z',
        run: () => {
          callbacksRef?.current?.onToggleWordWrap?.()
          return true
        },
      },
      // VS Code Line Operations (P0.2)
      { key: 'Mod-l', run: vsSelectLine },
      { key: 'Mod-Shift-Enter', run: insertBlankLineAbove },
      { key: 'Mod-Enter', run: insertBlankLine },
      { key: 'Mod-Shift-k', run: deleteLine },
      { key: 'Alt-ArrowUp', run: moveLineUp },
      { key: 'Alt-ArrowDown', run: moveLineDown },
      { key: 'Shift-Alt-ArrowUp', run: copyLineUp },
      { key: 'Shift-Alt-ArrowDown', run: copyLineDown },
      { key: 'Mod-[', run: indentLess },
      { key: 'Mod-]', run: indentMore },
      { key: 'Mod-/', run: toggleComment },
      { key: 'Shift-Alt-a', run: toggleBlockComment },
      { key: 'Mod-Shift-\\', run: cursorMatchingBracket },
      {
        key: 'Mod-c',
        run: (v) => copyWholeLineIfEmpty(v, clipboardState),
      },
      {
        key: 'Mod-x',
        run: (v) => cutWholeLineIfEmpty(v, clipboardState),
      },
      // Markdown formatting
      { key: 'Mod-b', run: (v) => formatSourceWrap(v, 'bold') },
      { key: 'Mod-i', run: (v) => formatSourceWrap(v, 'italic') },
      { key: 'Mod-k', run: (v) => formatSourceWrap(v, 'link') },
      // Built-in keymaps
      ...closeBracketsKeymap,
      ...foldKeymap,
      indentWithTab,
      ...historyKeymap,
      ...defaultKeymap,
    ]),
    EditorView.domEventHandlers({
      compositionstart() {
        callbacksRef?.current?.onComposingChange?.(true)
      },
      compositionend() {
        callbacksRef?.current?.onComposingChange?.(false)
      },
      blur() {
        callbacksRef?.current?.onSaveNow?.()
      },
      paste(event, view) {
        const text = event.clipboardData?.getData('text/plain') || ''
        if (pasteWholeLineAbove(view, text, clipboardState)) {
          event.preventDefault()
          return true
        }
        return false
      },
    }),
    EditorView.updateListener.of((update) => {
      if (update.docChanged && !applyingRef?.current) {
        callbacksRef?.current?.onChange?.(update.state.sliceDoc())
      }
      if (update.selectionSet || update.docChanged) {
        const sel = update.state.selection.main
        const line = update.state.doc.lineAt(sel.head)
        callbacksRef?.current?.onCursorChange?.({
          line: line.number,
          col: sel.head - line.from + 1,
          selected: Math.abs(sel.to - sel.from),
        })
      }
      if (update.docChanged || update.selectionSet) {
        callbacksRef?.current?.onViewUpdate?.(update.view)
      }
    }),
  ]
}

export function createScratchEditorState(doc, options) {
  return EditorState.create({
    doc: doc || '',
    extensions: createScratchEditorExtensions(options),
  })
}
