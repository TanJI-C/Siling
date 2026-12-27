/**
 * Pure & DOM utilities for Agent 工作台 in-page keyword search (`⌘F` / `Ctrl+F`).
 *
 * Uses the CSS Custom Highlight API (`CSS.highlights`) so search highlighting
 * performs zero DOM mutations — fully compatible with React reconciliation,
 * live streaming Markdown, syntax-highlighted code spans, KaTeX, and selection toolbars.
 */

export const UAW_FIND_HIGHLIGHT_MATCH = 'uaw-find-match'
export const UAW_FIND_HIGHLIGHT_CURRENT = 'uaw-find-current'
export const DEFAULT_FIND_MAX_MATCHES = 5000

export const DEFAULT_FIND_EXCLUDE_SELECTOR = [
  '[data-uaw-find-bar]',
  '.uaw-stage-composer',
  '.uaw-sel-toolbar',
  '.uaw-img-lightbox',
  '.uaw-sq-panel',
  '.katex-mathml',
  'script',
  'style',
  'noscript',
  'textarea',
  'input',
  'select',
  'svg',
].join(', ')

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g

function stripAnsiLocal(str = '') {
  return String(str || '').replace(ANSI_ESCAPE_RE, '')
}

const BLOCK_BOUNDARY_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'BUTTON',
  'DD',
  'DETAILS',
  'DIALOG',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HGROUP',
  'HR',
  'LABEL',
  'LEGEND',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'SUMMARY',
  'TABLE',
  'TBODY',
  'TD',
  'TFOOT',
  'TH',
  'THEAD',
  'TR',
  'UL',
])

/**
 * Normalize a raw find query. Whitespace-only input is treated as empty;
 * non-empty queries preserve intentional leading/trailing spaces.
 */
export function normalizeFindQuery(raw = '') {
  const s = String(raw ?? '')
  return s.trim() ? s : ''
}

export function textContainsFindQuery(text, query, caseSensitive = false) {
  const q = normalizeFindQuery(query)
  if (!q) return false
  const hay = String(text ?? '')
  if (!hay) return false
  return caseSensitive ? hay.includes(q) : hay.toLowerCase().includes(q.toLowerCase())
}

/**
 * Check whether a UAW timeline item contains the search query in any rendered field.
 * Used to auto-expand hidden earlier turns and collapsed process/disclosure blocks
 * while a search query is active.
 */
export function itemMatchesFindQuery(item, query, caseSensitive = false) {
  const q = normalizeFindQuery(query)
  if (!q || !item || typeof item !== 'object') return false
  const hit = (val) => textContainsFindQuery(val, q, caseSensitive)

  switch (item.type) {
    case 'user_message': {
      if (hit(item.text)) return true
      if (Array.isArray(item.quotes)) {
        for (const qt of item.quotes) {
          if (hit(qt?.text) || hit(qt?.label)) return true
        }
      }
      if (Array.isArray(item.attachments)) {
        for (const att of item.attachments) {
          if (hit(att?.name) || hit(att?.path)) return true
        }
      }
      return false
    }
    case 'assistant_message':
      return hit(item.text)
    case 'reasoning':
      return hit(item.summary) || hit(item.text)
    case 'command_execution':
      return hit(item.command) || hit(stripAnsiLocal(item.output || '')) || hit(item.cwd)
    case 'file_change': {
      if (!Array.isArray(item.changes)) return false
      for (const ch of item.changes) {
        if (hit(ch?.path) || hit(ch?.diff) || hit(ch?.kind)) return true
      }
      return false
    }
    case 'tool_call': {
      if (hit(item.title) || hit(item.name) || hit(item.server) || hit(item.error)) return true
      if (item.output && hit(stripAnsiLocal(item.output))) return true
      if (item.arguments != null) {
        let argStr = ''
        if (typeof item.arguments === 'string') {
          argStr = item.arguments
        } else {
          try {
            argStr = JSON.stringify(item.arguments, null, 2)
          } catch {
            argStr = String(item.arguments)
          }
        }
        if (hit(argStr)) return true
      }
      if (Array.isArray(item.locations)) {
        for (const loc of item.locations) {
          if (hit(loc?.path) || (loc?.line && hit(`${loc.path}:${loc.line}`))) return true
        }
      }
      return false
    }
    case 'plan': {
      if (hit(item.text)) return true
      if (Array.isArray(item.entries)) {
        for (const entry of item.entries) {
          if (hit(entry?.content)) return true
        }
      }
      return false
    }
    case 'web_search':
      return hit(item.query)
    case 'image_output':
      return hit(item.caption) || hit(item.path)
    case 'system_notice':
      return hit(item.title) || hit(item.text)
    default:
      return hit(item.text) || hit(item.output) || hit(item.title)
  }
}

export function turnMatchesFindQuery(turn, query, caseSensitive = false) {
  const q = normalizeFindQuery(query)
  if (!q || !turn || typeof turn !== 'object') return false
  if (turn.error && textContainsFindQuery(turn.error, q, caseSensitive)) return true
  const items = Array.isArray(turn.items) ? turn.items : []
  for (const item of items) {
    if (itemMatchesFindQuery(item, q, caseSensitive)) return true
  }
  return false
}

/**
 * Wrap-around match index navigation (`delta = +1` for next, `-1` for previous).
 */
export function computeNextMatchIndex(currentIndex, total, delta = 1) {
  if (!Number.isFinite(total) || total <= 0) return -1
  if (!Number.isFinite(currentIndex) || currentIndex < 0 || currentIndex >= total) {
    return delta < 0 ? total - 1 : 0
  }
  return (((currentIndex + delta) % total) + total) % total
}

function closestBlockAncestor(node, root) {
  let cur = node?.parentElement || null
  while (cur && cur !== root) {
    if (BLOCK_BOUNDARY_TAGS.has(cur.tagName)) return cur
    cur = cur.parentElement
  }
  return root
}

function isElementVisibleForFind(el) {
  if (!el) return false
  if (typeof el.getClientRects === 'function' && el.getClientRects().length > 0) return true
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el)
    if (style.display === 'contents' && style.visibility !== 'hidden') return true
  }
  return false
}

/**
 * Walk visible text nodes under `container`, grouping consecutive text nodes inside
 * the same block ancestor so matches spanning inline elements (such as syntax-highlighted
 * code tokens, `<strong>`, `<code>`, `<a>`) resolve seamlessly into DOM `Range` objects.
 */
export function findTextRangesInContainer(
  container,
  query,
  {
    caseSensitive = false,
    excludeSelector = DEFAULT_FIND_EXCLUDE_SELECTOR,
    maxMatches = DEFAULT_FIND_MAX_MATCHES,
  } = {},
) {
  const q = normalizeFindQuery(query)
  if (!q || !container || typeof document === 'undefined') {
    return { ranges: [], totalCount: 0, capped: false }
  }

  const doc = container.ownerDocument || document
  const NodeFilterRef = doc.defaultView?.NodeFilter || globalThis.NodeFilter
  const NodeRef = doc.defaultView?.Node || globalThis.Node
  if (!NodeFilterRef || !NodeRef || typeof doc.createTreeWalker !== 'function') {
    return { ranges: [], totalCount: 0, capped: false }
  }

  const needle = caseSensitive ? q : q.toLowerCase()
  const needleLen = needle.length
  const ranges = []
  let totalCount = 0
  let capped = false

  const walker = doc.createTreeWalker(
    container,
    NodeFilterRef.SHOW_ELEMENT | NodeFilterRef.SHOW_TEXT,
    {
      acceptNode(node) {
        if (node.nodeType === NodeRef.ELEMENT_NODE) {
          if (excludeSelector && typeof node.matches === 'function' && node.matches(excludeSelector)) {
            return NodeFilterRef.FILTER_REJECT
          }
          if (node.hasAttribute?.('hidden')) {
            return NodeFilterRef.FILTER_REJECT
          }
          if (node.getAttribute?.('aria-hidden') === 'true' && !node.closest?.('.katex-html')) {
            return NodeFilterRef.FILTER_REJECT
          }
          const parent = node.parentElement
          if (parent && parent.tagName === 'DETAILS' && !parent.open && node.tagName !== 'SUMMARY') {
            return NodeFilterRef.FILTER_REJECT
          }
          if (node.tagName === 'BR') {
            return NodeFilterRef.FILTER_ACCEPT
          }
          return NodeFilterRef.FILTER_SKIP
        }
        if (node.nodeType === NodeRef.TEXT_NODE) {
          if (!node.nodeValue) return NodeFilterRef.FILTER_SKIP
          return NodeFilterRef.FILTER_ACCEPT
        }
        return NodeFilterRef.FILTER_SKIP
      },
    },
  )

  let currentBlock = null
  let groupSegments = []
  let groupLen = 0

  const flushGroup = () => {
    if (!groupSegments.length) return
    if (capped) {
      groupSegments = []
      groupLen = 0
      return
    }

    const groupText =
      groupSegments.length === 1
        ? groupSegments[0].text
        : groupSegments.map((seg) => seg.text).join('')
    const haystack = caseSensitive ? groupText : groupText.toLowerCase()

    let searchFrom = 0
    let segPtr = 0

    while (searchFrom <= haystack.length - needleLen) {
      const idx = haystack.indexOf(needle, searchFrom)
      if (idx === -1) break
      const matchEnd = idx + needleLen

      if (ranges.length >= maxMatches) {
        capped = true
        break
      }

      while (segPtr < groupSegments.length && groupSegments[segPtr].end <= idx) {
        segPtr++
      }
      if (segPtr >= groupSegments.length) break

      const startSeg = groupSegments[segPtr]
      let endPtr = segPtr
      while (endPtr < groupSegments.length && groupSegments[endPtr].end < matchEnd) {
        endPtr++
      }
      const endSeg = groupSegments[Math.min(endPtr, groupSegments.length - 1)]

      const startOffset = Math.max(0, Math.min(idx - startSeg.start, startSeg.node.nodeValue.length))
      const endOffset = Math.max(0, Math.min(matchEnd - endSeg.start, endSeg.node.nodeValue.length))

      try {
        const range = doc.createRange()
        range.setStart(startSeg.node, startOffset)
        range.setEnd(endSeg.node, endOffset)
        ranges.push(range)
        totalCount++
      } catch {
        // Ignore transient DOM offset errors
      }

      searchFrom = matchEnd
    }

    groupSegments = []
    groupLen = 0
  }

  let node = walker.nextNode()
  while (node && !capped) {
    if (node.nodeType === NodeRef.ELEMENT_NODE && node.tagName === 'BR') {
      flushGroup()
      currentBlock = null
    } else if (node.nodeType === NodeRef.TEXT_NODE) {
      const parentEl = node.parentElement
      if (parentEl && isElementVisibleForFind(parentEl)) {
        const block = closestBlockAncestor(node, container)
        if (block !== currentBlock) {
          flushGroup()
          currentBlock = block
        }
        const text = node.nodeValue
        groupSegments.push({
          node,
          text,
          start: groupLen,
          end: groupLen + text.length,
        })
        groupLen += text.length
      }
    }
    node = walker.nextNode()
  }
  flushGroup()

  return { ranges, totalCount, capped }
}

/**
 * Apply match highlights via CSS Custom Highlight API (`CSS.highlights`).
 * Returns true if applied, false if unsupported in the current engine.
 */
export function applyCssHighlights(ranges = [], activeIndex = -1) {
  if (typeof CSS === 'undefined' || !CSS?.highlights || typeof Highlight === 'undefined') {
    return false
  }
  if (!Array.isArray(ranges) || ranges.length === 0) {
    CSS.highlights.delete(UAW_FIND_HIGHLIGHT_MATCH)
    CSS.highlights.delete(UAW_FIND_HIGHLIGHT_CURRENT)
    return true
  }

  const validActive = activeIndex >= 0 && activeIndex < ranges.length ? activeIndex : -1
  const otherRanges = []
  for (let i = 0; i < ranges.length; i++) {
    if (i !== validActive) otherRanges.push(ranges[i])
  }

  if (otherRanges.length > 0) {
    const matchHighlight = new Highlight(...otherRanges)
    matchHighlight.priority = 1
    CSS.highlights.set(UAW_FIND_HIGHLIGHT_MATCH, matchHighlight)
  } else {
    CSS.highlights.delete(UAW_FIND_HIGHLIGHT_MATCH)
  }

  if (validActive >= 0) {
    const currentHighlight = new Highlight(ranges[validActive])
    currentHighlight.priority = 2
    CSS.highlights.set(UAW_FIND_HIGHLIGHT_CURRENT, currentHighlight)
  } else {
    CSS.highlights.delete(UAW_FIND_HIGHLIGHT_CURRENT)
  }

  return true
}

export function clearCssHighlights() {
  if (typeof CSS === 'undefined' || !CSS?.highlights) return
  CSS.highlights.delete(UAW_FIND_HIGHLIGHT_MATCH)
  CSS.highlights.delete(UAW_FIND_HIGHLIGHT_CURRENT)
}

function getRangeRect(range) {
  if (!range || typeof range.getBoundingClientRect !== 'function') return null
  const rect = range.getBoundingClientRect()
  if (rect && (rect.width > 0 || rect.height > 0)) return rect
  if (typeof range.getClientRects === 'function') {
    const rects = range.getClientRects()
    if (rects && rects.length > 0) return rects[0]
  }
  return rect
}

function isScrollableAxis(el, axis) {
  if (!el || typeof window === 'undefined') return false
  const style = window.getComputedStyle(el)
  if (axis === 'y') {
    return (
      el.scrollHeight > el.clientHeight + 2 &&
      (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay')
    )
  }
  return (
    el.scrollWidth > el.clientWidth + 2 &&
    (style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowX === 'overlay')
  )
}

/**
 * Scroll all scrollable ancestors (inner `<pre>` / step groups first, then outer
 * `.uaw-timeline` / stage scroll container) so the target `Range` sits comfortably
 * in view without hiding behind the floating find bar or bottom composer.
 */
export function scrollRangeIntoView(range, rootContainer = null, { topClearance = 68, bottomClearance = 44 } = {}) {
  if (!range || typeof window === 'undefined') return false
  const startNode = range.startContainer
  const startEl = startNode?.nodeType === 1 ? startNode : startNode?.parentElement
  if (!startEl) return false

  const ancestors = []
  let cur = startEl
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (isScrollableAxis(cur, 'y') || isScrollableAxis(cur, 'x')) {
      ancestors.push(cur)
    }
    if (cur === rootContainer) break
    cur = cur.parentElement
  }

  if (ancestors.length === 0) {
    if (typeof startEl.scrollIntoView === 'function') {
      startEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' })
      return true
    }
    return false
  }

  for (let i = 0; i < ancestors.length; i++) {
    const scroller = ancestors[i]
    const rect = getRangeRect(range)
    if (!rect) continue
    const box = scroller.getBoundingClientRect()
    const isOuterMost = i === ancestors.length - 1
    const topPad = isOuterMost ? Math.min(topClearance, Math.floor(box.height * 0.25)) : 24
    const botPad = isOuterMost ? Math.min(bottomClearance, Math.floor(box.height * 0.25)) : 24

    if (isScrollableAxis(scroller, 'y')) {
      const above = rect.top < box.top + topPad
      const below = rect.bottom > box.bottom - botPad
      if (above || below) {
        const targetOffsetFromTop = Math.max(topPad, Math.floor(box.height * 0.42))
        const deltaY = rect.top - (box.top + targetOffsetFromTop)
        scroller.scrollTop = Math.max(0, scroller.scrollTop + deltaY)
      }
    }

    if (isScrollableAxis(scroller, 'x')) {
      const leftPad = 24
      const rightPad = 24
      const leftOf = rect.left < box.left + leftPad
      const rightOf = rect.right > box.right - rightPad
      if (leftOf || rightOf) {
        const deltaX = rect.left - (box.left + Math.floor(box.width * 0.25))
        scroller.scrollLeft = Math.max(0, scroller.scrollLeft + deltaX)
      }
    }
  }

  return true
}
