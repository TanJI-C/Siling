import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createImeCompositionTracker, isImeComposingEvent } from '../workspace/shell/ime-guard.mjs'

const workspaceRoot = dirname(dirname(fileURLToPath(import.meta.url)))

function makeKeyEvent(overrides = {}) {
  const nativeEvent = {
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    which: 13,
    isComposing: false,
    ...(overrides.nativeEvent || {}),
  }
  return {
    key: nativeEvent.key,
    code: nativeEvent.code,
    keyCode: nativeEvent.keyCode,
    which: nativeEvent.which,
    isComposing: nativeEvent.isComposing,
    ...overrides,
    nativeEvent,
  }
}

test('isImeComposingEvent detects all IME signals across DOM and React synthetic events', () => {
  assert.equal(isImeComposingEvent(null), false)
  assert.equal(isImeComposingEvent(makeKeyEvent()), false)
  assert.equal(isImeComposingEvent(makeKeyEvent({ isComposing: true })), true)
  assert.equal(isImeComposingEvent(makeKeyEvent({ isComposing: false, nativeEvent: { isComposing: true } })), true)
  assert.equal(isImeComposingEvent(makeKeyEvent({ keyCode: 229, nativeEvent: { keyCode: 229, isComposing: false } })), true)
  assert.equal(isImeComposingEvent(makeKeyEvent({ keyCode: 13, nativeEvent: { keyCode: 229, isComposing: false } })), true)
  assert.equal(isImeComposingEvent(makeKeyEvent({ which: 229, nativeEvent: { which: 229, isComposing: false } })), true)
  assert.equal(isImeComposingEvent(makeKeyEvent({ key: 'Process', nativeEvent: { key: 'Process', keyCode: 13 } })), true)
})

test('macOS Safari / WKWebView: ignores Enter with keyCode 229 fired after compositionend, then allows next Enter', () => {
  let clock = 1000
  const ime = createImeCompositionTracker({ postEndGraceMs: 80, now: () => clock })

  ime.onCompositionStart()
  assert.equal(ime.isComposing(), true)

  // WebKit fires compositionend BEFORE the confirming Enter keydown
  clock = 1200
  ime.onCompositionEnd()
  assert.equal(ime.isComposing(), false)

  clock = 1202
  const trailingImeEnter = makeKeyEvent({
    key: 'Enter',
    keyCode: 229,
    nativeEvent: { key: 'Enter', keyCode: 229, isComposing: false },
  })
  assert.equal(ime.shouldIgnoreKeyDown(trailingImeEnter), true)

  // Subsequent intentional Enter (even 30ms later) must NOT be blocked because trailing event was consumed
  clock = 1232
  const realSendEnter = makeKeyEvent({ key: 'Enter', keyCode: 13 })
  assert.equal(ime.shouldIgnoreKeyDown(realSendEnter), false)
})

test('macOS third-party IME (WeType/Sogou/Rime): ignores keyCode 13 Enter immediately after compositionend, then allows next Enter', () => {
  let clock = 2000
  const ime = createImeCompositionTracker({ postEndGraceMs: 80, now: () => clock })

  ime.onCompositionStart()
  clock = 2150
  ime.onCompositionEnd()

  // Trailing Enter dispatched synchronously / within a few ms with keyCode 13 and isComposing false
  clock = 2155
  const trailingImeEnter = makeKeyEvent({
    key: 'Enter',
    keyCode: 13,
    nativeEvent: { key: 'Enter', keyCode: 13, isComposing: false },
  })
  assert.equal(ime.shouldIgnoreKeyDown(trailingImeEnter), true)

  // Real Enter pressed right after must send immediately
  clock = 2190
  assert.equal(ime.shouldIgnoreKeyDown(makeKeyEvent({ key: 'Enter', keyCode: 13 })), false)
})

test('Chrome / Firefox: ignores Enter during composition and allows normal Enter after grace window', () => {
  let clock = 3000
  const ime = createImeCompositionTracker({ postEndGraceMs: 80, now: () => clock })

  ime.onCompositionStart()
  clock = 3100
  assert.equal(
    ime.shouldIgnoreKeyDown(makeKeyEvent({ key: 'Enter', keyCode: 229, nativeEvent: { isComposing: true, keyCode: 229 } })),
    true,
  )

  clock = 3102
  ime.onCompositionEnd()

  // Intentional Enter pressed after composition finishes
  clock = 3250
  assert.equal(ime.shouldIgnoreKeyDown(makeKeyEvent({ key: 'Enter', keyCode: 13 })), false)
})

test('non-Enter keydown after compositionend clears pending guard so next Enter sends', () => {
  let clock = 4000
  const ime = createImeCompositionTracker({ postEndGraceMs: 80, now: () => clock })

  ime.onCompositionStart()
  clock = 4050
  ime.onCompositionEnd()

  // Space or regular character commits/follows
  clock = 4052
  assert.equal(ime.shouldIgnoreKeyDown(makeKeyEvent({ key: ' ', code: 'Space', keyCode: 32 })), false)

  // Immediate Enter after Space must send
  clock = 4080
  assert.equal(ime.shouldIgnoreKeyDown(makeKeyEvent({ key: 'Enter', keyCode: 13 })), false)
})

test('reset / blur clears active composing state so Enter cannot get stuck', () => {
  const ime = createImeCompositionTracker({ now: () => 5000 })
  ime.onCompositionStart()
  assert.equal(ime.shouldIgnoreKeyDown(makeKeyEvent({ key: 'Enter', keyCode: 13 })), true)

  ime.reset()
  assert.equal(ime.isComposing(), false)
  assert.equal(ime.shouldIgnoreKeyDown(makeKeyEvent({ key: 'Enter', keyCode: 13 })), false)
})

test('UawComposer and primary Enter-submitting inputs wire up shared IME composition guard', () => {
  const files = [
    'workspace/agents/uaw-composer.jsx',
    'workspace/agents/uaw-timeline.jsx',
    'workspace/agents/uaw-bot-studio.jsx',
    'workspace/capture/clip-view.jsx',
    'workspace/personal/personal-view.jsx',
    'workspace/personal/personal-calendar.jsx',
    'workspace/agents/uaw-sidebar.jsx',
    'agent-chat-window/workspace-session-drawer.jsx',
    'workspace/agents/uaw-git-graph.jsx',
    'workspace/agents/uaw-workspace.jsx',
    'workspace/library/pdf-reader.jsx',
    'workspace/notes/journal-view.jsx',
  ]
  for (const rel of files) {
    const src = readFileSync(join(workspaceRoot, rel), 'utf8')
    assert.match(src, /createImeCompositionTracker/, `${rel} should use createImeCompositionTracker`)
    assert.match(src, /onCompositionStart=/, `${rel} should listen to onCompositionStart`)
    assert.match(src, /onCompositionEnd=/, `${rel} should listen to onCompositionEnd`)
    assert.match(src, /shouldIgnoreKeyDown\(/, `${rel} should check shouldIgnoreKeyDown`)
  }
})
