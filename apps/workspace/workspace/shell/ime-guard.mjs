/**
 * Shared IME (Input Method Editor) composition guard for keyboard shortcuts.
 *
 * Handles cross-browser quirks on macOS, especially WebKit / Safari / WKWebView
 * (used by Siling's native macOS desktop app), where confirming IME composition
 * with `Enter` fires `compositionend` *before* `keydown`, producing a trailing
 * `keydown` with `isComposing === false` and `keyCode === 229` (or `keyCode === 13`
 * on some third-party macOS IMEs such as WeType, Sogou, or Rime).
 */

const POST_COMPOSITION_GUARDED_KEYS = new Set([
  'Enter',
  'Escape',
  'Tab',
  'ArrowUp',
  'ArrowDown',
])

const POST_COMPOSITION_GUARDED_CODES = new Set([
  'Enter',
  'NumpadEnter',
  'Escape',
  'Tab',
])

function defaultNow() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

export function isImeComposingEvent(event) {
  if (!event) return false
  const native = event.nativeEvent || event
  return Boolean(
    event.isComposing ||
      native.isComposing ||
      event.key === 'Process' ||
      native.key === 'Process' ||
      event.keyCode === 229 ||
      native.keyCode === 229 ||
      event.which === 229 ||
      native.which === 229,
  )
}

function isPostCompositionGuardedKey(event) {
  if (!event) return false
  const native = event.nativeEvent || event
  const key = event.key ?? native.key
  const code = event.code ?? native.code
  return POST_COMPOSITION_GUARDED_KEYS.has(key) || POST_COMPOSITION_GUARDED_CODES.has(code)
}

export function createImeCompositionTracker({ postEndGraceMs = 80, now = defaultNow } = {}) {
  let composing = false
  let compositionEndedAt = 0

  const onCompositionStart = () => {
    composing = true
    compositionEndedAt = 0
  }

  const onCompositionUpdate = () => {
    composing = true
  }

  const onCompositionEnd = () => {
    composing = false
    compositionEndedAt = now()
  }

  const reset = () => {
    composing = false
    compositionEndedAt = 0
  }

  const shouldIgnoreKeyDown = (event) => {
    if (isImeComposingEvent(event)) {
      if (compositionEndedAt > 0) {
        compositionEndedAt = 0
      }
      return true
    }

    if (composing) {
      return true
    }

    if (compositionEndedAt > 0) {
      const elapsed = now() - compositionEndedAt
      compositionEndedAt = 0
      if (elapsed >= 0 && elapsed <= postEndGraceMs && isPostCompositionGuardedKey(event)) {
        return true
      }
    }

    return false
  }

  const isComposing = () => composing

  return {
    onCompositionStart,
    onCompositionUpdate,
    onCompositionEnd,
    reset,
    shouldIgnoreKeyDown,
    isComposing,
  }
}
