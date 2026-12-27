import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorSelection, EditorState } from '@codemirror/state'
import {
  copyLineDown,
  copyLineUp,
  cursorMatchingBracket,
  deleteLine,
  indentLess,
  indentMore,
  insertBlankLine,
  moveLineDown,
  moveLineUp,
  toggleComment,
  undo,
} from '@codemirror/commands'
import { insertBracket } from '@codemirror/autocomplete'
import { foldable } from '@codemirror/language'
import {
  ScratchTabStateCache,
  applyGoToLine,
  buildSearchQuery,
  computeSearchStats,
  copyWholeLineIfEmpty,
  createScratchEditorState,
  cutWholeLineIfEmpty,
  formatSourceWrap,
  insertBlankLineAbove,
  parseGoToLineInput,
  pasteWholeLineAbove,
  syncExternalContent,
  vsSelectLine,
  wrapSelectionWithDelimiter,
} from '../workspace/notes/scratchpad-editor.mjs'

function makeHarness(doc, { selection = 0, language = 'markdown', wordWrap = true, showLineNumbers = true } = {}) {
  let state = createScratchEditorState(doc, { language, wordWrap, showLineNumbers })
  const sel =
    typeof selection === 'number'
      ? EditorSelection.cursor(selection)
      : EditorSelection.single(selection.anchor, selection.head)
  state = state.update({ selection: sel }).state
  const harness = {
    get state() {
      return state
    },
    dispatch(trOrSpec) {
      const tr = trOrSpec?.state ? trOrSpec : state.update(trOrSpec)
      state = tr.state
    },
    moveVertically(range, forward) {
      const line = state.doc.lineAt(range.head)
      const col = range.head - line.from
      const targetLineNum = Math.max(1, Math.min(state.doc.lines, line.number + (forward ? 1 : -1)))
      const target = state.doc.line(targetLineNum)
      return EditorSelection.cursor(target.from + Math.min(col, target.length))
    },
  }
  return harness
}

test('P0.2: vsSelectLine selects full line with newline and expands downward on repeated calls', () => {
  const h = makeHarness('alpha\nbeta\ngamma', { selection: 2 })
  assert.equal(vsSelectLine(h), true)
  assert.equal(h.state.sliceDoc(h.state.selection.main.from, h.state.selection.main.to), 'alpha\n')

  assert.equal(vsSelectLine(h), true)
  assert.equal(h.state.sliceDoc(h.state.selection.main.from, h.state.selection.main.to), 'alpha\nbeta\n')

  assert.equal(vsSelectLine(h), true)
  assert.equal(h.state.sliceDoc(h.state.selection.main.from, h.state.selection.main.to), 'alpha\nbeta\ngamma')

  // Repeated call at EOF stays cleanly selected without throwing
  assert.equal(vsSelectLine(h), true)
  assert.equal(h.state.selection.main.from, 0)
  assert.equal(h.state.selection.main.to, h.state.doc.length)
})

test('P0.2: insertBlankLineAbove preserves leading indentation without splitting line', () => {
  const h = makeHarness('first\n    indented text\nlast', { selection: 14 })
  assert.equal(insertBlankLineAbove(h), true)
  assert.equal(h.state.sliceDoc(), 'first\n    \n    indented text\nlast')
  assert.equal(h.state.selection.main.head, 10)
})

test('P0.2: empty-selection copy/cut whole line and paste whole line above', () => {
  const clipboard = { lastWholeLine: '' }
  const copied = []
  const copyFn = (text) => {
    copied.push(text)
    return true
  }

  // Copy with empty selection copies full line with newline
  const h1 = makeHarness('line 1\nline 2\nline 3', { selection: 9 })
  assert.equal(copyWholeLineIfEmpty(h1, clipboard, copyFn), true)
  assert.equal(copied.at(-1), 'line 2\n')
  assert.equal(clipboard.lastWholeLine, 'line 2\n')

  // Non-empty selection returns false (defers to native clipboard)
  const hSel = makeHarness('line 1\nline 2', { selection: { anchor: 0, head: 4 } })
  assert.equal(copyWholeLineIfEmpty(hSel, clipboard, copyFn), false)
  assert.equal(cutWholeLineIfEmpty(hSel, clipboard, copyFn), false)

  // Cut middle line removes line and trailing newline
  const h2 = makeHarness('line 1\nline 2\nline 3', { selection: 9 })
  assert.equal(cutWholeLineIfEmpty(h2, clipboard, copyFn), true)
  assert.equal(h2.state.sliceDoc(), 'line 1\nline 3')
  assert.equal(copied.at(-1), 'line 2\n')

  // Cut last line removes preceding newline
  const hLast = makeHarness('line 1\nline 2', { selection: 10 })
  assert.equal(cutWholeLineIfEmpty(hLast, clipboard, copyFn), true)
  assert.equal(hLast.state.sliceDoc(), 'line 1')

  // Paste whole line with collapsed cursor inserts directly above current line
  const hPaste = makeHarness('alpha\nbeta', { selection: 8 }) // cursor in 'beta' at col 2
  clipboard.lastWholeLine = 'copied\n'
  assert.equal(pasteWholeLineAbove(hPaste, 'copied\n', clipboard), true)
  assert.equal(hPaste.state.sliceDoc(), 'alpha\ncopied\nbeta')
  assert.equal(hPaste.state.doc.lineAt(hPaste.state.selection.main.head).text, 'beta')
})

test('P0.2: line move/copy/delete/indent/comment commands work in ScratchCodeEditor state', () => {
  const h = makeHarness('a\nb\nc', { selection: 2, language: 'python' }) // on 'b'
  moveLineUp(h)
  assert.equal(h.state.sliceDoc(), 'b\na\nc')

  moveLineDown(h)
  assert.equal(h.state.sliceDoc(), 'a\nb\nc')

  copyLineDown(h)
  assert.equal(h.state.sliceDoc(), 'a\nb\nb\nc')

  copyLineUp(h)
  assert.equal(h.state.sliceDoc(), 'a\nb\nb\nb\nc')

  deleteLine(h)
  assert.equal(h.state.sliceDoc(), 'a\nb\nb\nc')

  indentMore(h)
  assert.equal(h.state.doc.lineAt(h.state.selection.main.head).text, '    b')

  indentLess(h)
  assert.equal(h.state.doc.lineAt(h.state.selection.main.head).text, 'b')

  toggleComment(h)
  assert.equal(h.state.doc.lineAt(h.state.selection.main.head).text, '# b')

  toggleComment(h)
  assert.equal(h.state.doc.lineAt(h.state.selection.main.head).text, 'b')

  insertBlankLine(h)
  assert.equal(h.state.doc.lines, 5)
})

test('P0.2: toggleComment uses HTML comments in Markdown and formatSourceWrap toggles bold/italic', () => {
  const hMd = makeHarness('hello world', { selection: 2, language: 'markdown' })
  toggleComment(hMd)
  assert.equal(hMd.state.sliceDoc(), '<!-- hello world -->')
  toggleComment(hMd)
  assert.equal(hMd.state.sliceDoc(), 'hello world')

  const hFmt = makeHarness('hello world', { selection: { anchor: 0, head: 5 } })
  formatSourceWrap(hFmt, 'bold')
  assert.equal(hFmt.state.sliceDoc(), '**hello** world')
  // Pressing Mod-b again unwraps cleanly instead of nesting ****hello****
  formatSourceWrap(hFmt, 'bold')
  assert.equal(hFmt.state.sliceDoc(), 'hello world')

  formatSourceWrap(hFmt, 'italic')
  assert.equal(hFmt.state.sliceDoc(), '*hello* world')
  formatSourceWrap(hFmt, 'italic')
  assert.equal(hFmt.state.sliceDoc(), 'hello world')
})

test('P0.3: buildSearchQuery & computeSearchStats handle literal, case, wholeWord, and regexp', () => {
  const h = makeHarness('Foo foo foobar FOO\nline\\nliteral', { selection: { anchor: 4, head: 7 } })

  const qDefault = buildSearchQuery({ search: 'foo' })
  assert.deepEqual(computeSearchStats(h.state, qDefault), {
    total: 4,
    current: 2,
    valid: true,
    capped: false,
  })

  const qCase = buildSearchQuery({ search: 'foo', caseSensitive: true })
  assert.deepEqual(computeSearchStats(h.state, qCase), {
    total: 2,
    current: 1,
    valid: true,
    capped: false,
  })

  const qWhole = buildSearchQuery({ search: 'foo', wholeWord: true })
  assert.deepEqual(computeSearchStats(h.state, qWhole), {
    total: 3,
    current: 2,
    valid: true,
    capped: false,
  })

  // Literal mode matches \n literally rather than newline
  const qLiteral = buildSearchQuery({ search: '\\n', regexp: false })
  assert.equal(computeSearchStats(h.state, qLiteral).total, 1)

  const qRegex = buildSearchQuery({ search: 'f[o]{2}', regexp: true, caseSensitive: false })
  assert.equal(computeSearchStats(h.state, qRegex).total, 4)

  const qBadRegex = buildSearchQuery({ search: '[unclosed', regexp: true })
  assert.equal(computeSearchStats(h.state, qBadRegex).valid, false)
})

test('P0.3: parseGoToLineInput & applyGoToLine handle absolute, col, relative, percent, and bounds', () => {
  assert.deepEqual(parseGoToLineInput('12', 5, 50), { valid: true, line: 12, col: 1 })
  assert.deepEqual(parseGoToLineInput(':12', 5, 50), { valid: true, line: 12, col: 1 })
  assert.deepEqual(parseGoToLineInput('12:8', 5, 50), { valid: true, line: 12, col: 8 })
  assert.deepEqual(parseGoToLineInput('12,8', 5, 50), { valid: true, line: 12, col: 8 })
  assert.deepEqual(parseGoToLineInput('+10', 5, 50), { valid: true, line: 15, col: 1 })
  assert.deepEqual(parseGoToLineInput('-20', 5, 50), { valid: true, line: 1, col: 1 })
  assert.deepEqual(parseGoToLineInput('50%', 1, 40), { valid: true, line: 20, col: 1 })
  assert.deepEqual(parseGoToLineInput('999', 1, 10), { valid: true, line: 10, col: 1 })
  assert.deepEqual(parseGoToLineInput('abc', 1, 10), { valid: false })
  assert.deepEqual(parseGoToLineInput('', 1, 10), { valid: false })

  const h = makeHarness('one\ntwo three\nfour', { selection: 0 })
  const res = applyGoToLine(h, 2, 5)
  assert.equal(res.line, 2)
  assert.equal(res.col, 5)
  assert.equal(h.state.selection.main.head, 8)
})

test('P0.4: bracket auto-close, selection wrapping, matching bracket jump, and markdown folding', () => {
  // Auto-close brackets via @codemirror/autocomplete
  const hBracket = makeHarness('', { selection: 0, language: 'markdown' })
  const trOpen = insertBracket(hBracket.state, '(')
  assert.ok(trOpen)
  hBracket.dispatch(trOpen)
  assert.equal(hBracket.state.sliceDoc(), '()')
  assert.equal(hBracket.state.selection.main.head, 1)

  // Selection wrapping with quotes/brackets via insertBracket
  const hWrapQuote = makeHarness('hello', { selection: { anchor: 0, head: 5 }, language: 'markdown' })
  const trQuote = insertBracket(hWrapQuote.state, '"')
  assert.ok(trQuote)
  hWrapQuote.dispatch(trQuote)
  assert.equal(hWrapQuote.state.sliceDoc(), '"hello"')
  assert.equal(hWrapQuote.state.selection.main.from, 1)
  assert.equal(hWrapQuote.state.selection.main.to, 6)

  // Selection wrapping with Markdown delimiters (*, _, ~, `)
  const hWrapStar = makeHarness('focus', { selection: { anchor: 0, head: 5 }, language: 'markdown' })
  const tr1 = wrapSelectionWithDelimiter(hWrapStar.state, '*')
  assert.ok(tr1)
  hWrapStar.dispatch(tr1)
  assert.equal(hWrapStar.state.sliceDoc(), '*focus*')
  // Typing * a second time keeps inner selection wrapped -> **focus**
  const tr2 = wrapSelectionWithDelimiter(hWrapStar.state, '*')
  assert.ok(tr2)
  hWrapStar.dispatch(tr2)
  assert.equal(hWrapStar.state.sliceDoc(), '**focus**')

  // Empty selection does NOT wrap *
  const hEmpty = makeHarness('focus', { selection: 2 })
  assert.equal(wrapSelectionWithDelimiter(hEmpty.state, '*'), null)

  // Matching bracket jump
  const hMatch = makeHarness('fn(a, [1, 2])', { selection: 2, language: 'javascript' })
  cursorMatchingBracket(hMatch)
  assert.equal(hMatch.state.selection.main.head, 13)

  // Markdown heading foldability
  const hFold = makeHarness('# Section 1\nline a\nline b\n# Section 2\nline c', { language: 'markdown' })
  const line1 = hFold.state.doc.line(1)
  const foldRange = foldable(hFold.state, line1.from, line1.to)
  assert.ok(foldRange, 'Markdown heading should expose a foldable range')
  assert.equal(foldRange.from, line1.to)
})

test('P0.4: syncExternalContent preserves undo history and ScratchTabStateCache retains scroll/state', () => {
  const h = makeHarness('start', { selection: 5 })
  h.dispatch({ changes: { from: 5, insert: ' edit' } })
  assert.equal(h.state.sliceDoc(), 'start edit')

  // Simulate external sync (addToHistory: false)
  syncExternalContent(h, 'start edit!')
  assert.equal(h.state.sliceDoc(), 'start edit!')

  // Undo reverts user edit cleanly
  undo(h)
  assert.equal(h.state.sliceDoc(), 'start!')

  // Tab state cache saves/restores state and scroll positions and evicts cleanly
  const cache = new ScratchTabStateCache(2)
  const fakeViewA = { state: EditorState.create({ doc: 'tab A' }), scrollDOM: { scrollTop: 120, scrollLeft: 10 } }
  const fakeViewB = { state: EditorState.create({ doc: 'tab B' }), scrollDOM: { scrollTop: 45, scrollLeft: 0 } }
  const fakeViewC = { state: EditorState.create({ doc: 'tab C' }), scrollDOM: { scrollTop: 300, scrollLeft: 0 } }

  cache.save('a', fakeViewA)
  cache.save('b', fakeViewB)
  assert.equal(cache.get('a')?.scrollTop, 120)
  assert.equal(cache.get('a')?.state.sliceDoc(), 'tab A')

  // Evicts oldest when exceeding capacity
  cache.save('c', fakeViewC)
  assert.equal(cache.get('a'), null)
  assert.equal(cache.get('b')?.scrollTop, 45)
  assert.equal(cache.get('c')?.scrollTop, 300)

  cache.delete('b')
  assert.equal(cache.get('b'), null)
})
