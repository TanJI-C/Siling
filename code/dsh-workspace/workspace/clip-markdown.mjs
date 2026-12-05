/**
 * Multi-source HTML / terminal text -> GFM Markdown converter tailored for
 * AI chat apps (Web ChatGPT, Antigravity, Codex, Claude Code TUI) and browsers.
 *
 * Preserves GFM tables, fenced code blocks with language hints, KaTeX/MathJax
 * LaTeX annotations, nested lists, blockquotes, links, headings, and Unicode
 * box-drawing tables from terminals — with zero external DOM dependencies.
 */

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
])

const SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'head',
  'title', 'meta', 'link', 'object', 'embed', 'audio', 'video',
])

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'dialog', 'div',
  'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2',
  'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'main', 'nav', 'ol',
  'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th',
  'thead', 'tr', 'ul',
])

const SEMANTIC_HTML_TAGS = new Set([
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'blockquote', 'pre', 'a',
  'strong', 'b', 'em', 'i', 'del', 's', 'code', 'img', 'math', 'hr',
])

const TERMINAL_BUNDLE_IDS = new Set([
  'com.apple.terminal',
  'com.googlecode.iterm2',
  'com.mitchellh.ghostty',
  'dev.warp.warp-stable',
  'dev.warp.warp',
  'net.kovidgoyal.kitty',
  'com.github.wez.wezterm',
  'org.alacritty',
  'io.alacritty',
  'co.zeit.hyper',
  'com.raphaelamorim.rio',
  'org.tabby',
])

const TERMINAL_APP_NAMES = [
  'terminal', 'iterm', 'iterm2', 'ghostty', 'warp', 'kitty', 'wezterm',
  'alacritty', 'hyper', 'tabby', 'rio',
]

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  divide: '÷',
  plusmn: '±',
  le: '≤',
  ge: '≥',
  ne: '≠',
  asymp: '≈',
  rarr: '→',
  larr: '←',
  uarr: '↑',
  darr: '↓',
  harr: '↔',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  laquo: '«',
  raquo: '»',
}

export function decodeEntities(input) {
  if (!input || !input.includes('&')) return input || ''
  return input.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z][a-zA-Z0-9]+));/g, (full, hex, dec, name) => {
    if (hex) {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    if (dec) {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : full
  })
}

function parseAttributes(raw) {
  const attrs = {}
  if (!raw) return attrs
  const re = /([a-zA-Z0-9_:@.-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let m
  while ((m = re.exec(raw))) {
    const key = m[1].toLowerCase()
    const val = m[2] ?? m[3] ?? m[4] ?? ''
    attrs[key] = decodeEntities(val)
  }
  return attrs
}

/**
 * Lightweight, tolerant HTML5 fragment parser producing an element/text AST.
 * Handles unclosed tags, comments, raw-text elements (script/style), and nested tables/lists.
 */
export function parseHtml(html) {
  const root = { type: 'root', tag: '#root', attrs: {}, children: [] }
  if (!html || typeof html !== 'string') return root

  const stack = [root]
  const len = html.length
  let pos = 0

  const current = () => stack[stack.length - 1]
  const pushText = (text) => {
    if (!text) return
    const decoded = decodeEntities(text)
    if (!decoded) return
    const parent = current()
    const prev = parent.children[parent.children.length - 1]
    if (prev && prev.type === 'text') prev.value += decoded
    else parent.children.push({ type: 'text', value: decoded })
  }

  while (pos < len) {
    const lt = html.indexOf('<', pos)
    if (lt < 0) {
      pushText(html.slice(pos))
      break
    }
    if (lt > pos) {
      pushText(html.slice(pos, lt))
    }

    // Comment <!-- ... -->
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      pos = end < 0 ? len : end + 3
      continue
    }
    // Doctype / XML declaration / CDATA
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      if (html.startsWith('<![CDATA[', lt)) {
        const end = html.indexOf(']]>', lt + 9)
        if (end >= 0) {
          pushText(html.slice(lt + 9, end))
          pos = end + 3
          continue
        }
      }
      const gt = html.indexOf('>', lt + 2)
      pos = gt < 0 ? len : gt + 1
      continue
    }

    // Closing tag </tag>
    if (html[lt + 1] === '/') {
      const gt = html.indexOf('>', lt + 2)
      if (gt < 0) {
        pushText(html.slice(lt))
        break
      }
      const tag = html.slice(lt + 2, gt).trim().toLowerCase()
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === tag) {
          stack.length = i
          break
        }
      }
      pos = gt + 1
      continue
    }

    // Opening tag <tag ...>
    const tagMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(lt))
    if (!tagMatch) {
      pushText('<')
      pos = lt + 1
      continue
    }
    const tag = tagMatch[1].toLowerCase()
    let i = lt + tagMatch[0].length
    let quote = ''
    while (i < len) {
      const ch = html[i]
      if (quote) {
        if (ch === quote) quote = ''
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      }
      i++
    }
    if (i >= len) {
      pushText(html.slice(lt))
      break
    }

    const rawAttrs = html.slice(lt + tagMatch[0].length, i)
    const selfClosing = /\/\s*$/.test(rawAttrs)
    const attrs = parseAttributes(selfClosing ? rawAttrs.replace(/\/\s*$/, '') : rawAttrs)

    // Raw text elements like <script> or <style>: jump directly to closing tag
    if (tag === 'script' || tag === 'style') {
      const closeRe = new RegExp(`</${tag}\\s*>`, 'i')
      const rest = html.slice(i + 1)
      const cm = closeRe.exec(rest)
      pos = cm ? i + 1 + cm.index + cm[0].length : len
      continue
    }

    // Auto-close implicit peers for common HTML structures
    const top = current()
    if (tag === 'li' && top.tag === 'li') stack.pop()
    else if (tag === 'p' && top.tag === 'p') stack.pop()
    else if ((tag === 'td' || tag === 'th') && (top.tag === 'td' || top.tag === 'th')) stack.pop()
    else if (tag === 'tr') {
      while (stack.length > 1 && ['td', 'th', 'tr'].includes(current().tag)) stack.pop()
    }

    const node = { type: 'element', tag, attrs, children: [] }
    current().children.push(node)
    if (!selfClosing && !VOID_TAGS.has(tag)) {
      stack.push(node)
    }
    pos = i + 1
  }

  return root
}

function classList(node) {
  return String(node?.attrs?.class || '')
    .split(/\s+/)
    .filter(Boolean)
}

function hasClass(node, name) {
  return classList(node).includes(name)
}

function findFirst(node, predicate) {
  if (!node || node.type !== 'element') return null
  if (predicate(node)) return node
  for (const child of node.children || []) {
    const found = findFirst(child, predicate)
    if (found) return found
  }
  return null
}

function collectText(node, preserveWhitespace = false) {
  if (!node) return ''
  if (node.type === 'text') return node.value
  if (node.type === 'element') {
    if (SKIP_TAGS.has(node.tag) || node.tag === 'button') return ''
    if (node.tag === 'br') return '\n'
    const out = (node.children || []).map((c) => collectText(c, preserveWhitespace)).join('')
    if (!preserveWhitespace && BLOCK_TAGS.has(node.tag)) return '\n' + out + '\n'
    return out
  }
  return (node.children || []).map((c) => collectText(c, preserveWhitespace)).join('')
}

function extractLatexAnnotation(node) {
  const ann = findFirst(node, (n) => {
    if (n.tag !== 'annotation') return false
    const enc = (n.attrs?.encoding || '').toLowerCase()
    return !enc || enc.includes('tex')
  })
  if (ann) return collectText(ann, true).trim()
  if (node.attrs?.['data-latex']) return node.attrs['data-latex'].trim()
  if (node.attrs?.['data-math']) return node.attrs['data-math'].trim()
  return ''
}

function isMathNode(node) {
  if (!node || node.type !== 'element') return false
  if (node.tag === 'math') return true
  const classes = classList(node)
  if (classes.includes('katex-display') || classes.includes('katex') || classes.includes('MathJax')) return true
  if (node.attrs?.['data-latex'] || node.attrs?.['data-math']) return true
  return false
}

function isDisplayMath(node) {
  if (hasClass(node, 'katex-display')) return true
  if (node.tag === 'math' && node.attrs?.display === 'block') return true
  if (node.attrs?.['data-display'] === 'true' || node.attrs?.['data-display'] === 'block') return true
  return Boolean(findFirst(node, (n) => n.tag === 'math' && n.attrs?.display === 'block'))
}

function detectCodeLanguage(preNode, codeNode) {
  const candidates = [
    codeNode?.attrs?.class,
    preNode?.attrs?.class,
    codeNode?.attrs?.['data-language'],
    preNode?.attrs?.['data-language'],
    codeNode?.attrs?.['data-lang'],
    preNode?.attrs?.['data-lang'],
  ]
  for (const raw of candidates) {
    if (!raw) continue
    const m = /(?:^|\s)(?:language|lang)-([a-zA-Z0-9_+#.-]+)/i.exec(raw)
    if (m) return m[1].toLowerCase()
    if (/^[a-zA-Z0-9_+#.-]{1,24}$/.test(raw.trim()) && !/^(hljs|code|pre|shiki|notranslate)$/i.test(raw.trim())) {
      return raw.trim().toLowerCase()
    }
  }
  // Check ChatGPT / Antigravity / Codex header bar inside <pre> before <code>
  if (preNode && codeNode && preNode.children.length > 1) {
    for (const child of preNode.children) {
      if (child === codeNode || findFirst(child, (n) => n === codeNode)) continue
      const label = collectText(child, false)
        .replace(/copy\s*code|copied!?|复制代码|已复制|edit|run/gi, '')
        .trim()
      if (/^[a-zA-Z][a-zA-Z0-9_+#.-]{0,19}$/.test(label)) {
        return label.toLowerCase()
      }
    }
  }
  return ''
}

function makeCodeFence(code, lang = '') {
  const cleaned = code.replace(/^\n+|\n+$/g, '')
  const runs = cleaned.match(/`{3,}/g) || []
  const maxRun = runs.reduce((m, s) => Math.max(m, s.length), 2)
  const fence = '`'.repeat(Math.max(3, maxRun + 1))
  return `\n\n${fence}${lang}\n${cleaned}\n${fence}\n\n`
}

function wrapInlineCode(text) {
  if (!text) return ''
  const runs = text.match(/`+/g) || []
  const maxRun = runs.reduce((m, s) => Math.max(m, s.length), 0)
  const ticks = '`'.repeat(maxRun + 1)
  const pad = text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' ') && text.trim()) ? ' ' : ''
  return `${ticks}${pad}${text}${pad}${ticks}`
}

function isUiNoiseButton(node) {
  if (!node || node.type !== 'element') return false
  if (node.tag === 'button') return true
  if (node.attrs?.role === 'button') {
    const txt = collectText(node, false).trim()
    if (/^(copy|copy code|copied!?|复制|复制代码|已复制|edit|编辑|share|分享|展开|收起)$/i.test(txt)) return true
  }
  if (hasClass(node, 'katex-html') || hasClass(node, 'sr-only')) return true
  return false
}

function normalizeInlineSpaces(str) {
  return str.replace(/[ \t\r\n]+/g, ' ')
}

function serializeTable(tableNode, ctx) {
  const rows = []
  const collectRows = (node, inHead) => {
    if (!node || node.type !== 'element') return
    if (node.tag === 'tr') {
      const cells = []
      let allTh = true
      for (const child of node.children) {
        if (child.type !== 'element' || (child.tag !== 'td' && child.tag !== 'th')) continue
        if (child.tag !== 'th') allTh = false
        const cellMd = serializeChildren(child, { ...ctx, inTableCell: true })
          .replace(/\r?\n+/g, '<br>')
          .replace(/(?:<br>)+$/g, '')
          .replace(/^(?:<br>)+/g, '')
          .replace(/\|/g, '\\|')
          .replace(/\s+/g, ' ')
          .trim()
        const span = Math.min(Math.max(Number.parseInt(child.attrs?.colspan || '1', 10) || 1, 1), 12)
        cells.push(cellMd)
        for (let k = 1; k < span; k++) cells.push('')
      }
      if (cells.length) rows.push({ cells, isHeader: inHead || allTh })
      return
    }
    for (const child of node.children || []) {
      if (child.type === 'element') {
        collectRows(child, inHead || child.tag === 'thead')
      }
    }
  }
  collectRows(tableNode, false)
  if (!rows.length) return ''

  const colCount = rows.reduce((m, r) => Math.max(m, r.cells.length), 0)
  if (!colCount) return ''
  const padRow = (cells) => {
    const copy = cells.slice(0, colCount)
    while (copy.length < colCount) copy.push('')
    return '| ' + copy.join(' | ') + ' |'
  }

  let headerIdx = rows.findIndex((r) => r.isHeader)
  if (headerIdx < 0) headerIdx = 0
  const header = rows[headerIdx]
  const bodyRows = rows.filter((_, idx) => idx !== headerIdx)
  const sep = '| ' + Array.from({ length: colCount }, () => '---').join(' | ') + ' |'
  const lines = [padRow(header.cells), sep, ...bodyRows.map((r) => padRow(r.cells))]
  return '\n\n' + lines.join('\n') + '\n\n'
}

function serializeList(listNode, ctx) {
  const ordered = listNode.tag === 'ol'
  let index = Math.max(Number.parseInt(listNode.attrs?.start || '1', 10) || 1, 1)
  const items = []
  for (const child of listNode.children || []) {
    if (child.type !== 'element' || child.tag !== 'li') continue
    let checkbox = ''
    const firstInput = child.children.find((c) => c.type === 'element' && c.tag === 'input' && c.attrs?.type === 'checkbox')
    if (firstInput) {
      checkbox = Object.prototype.hasOwnProperty.call(firstInput.attrs, 'checked') ? '[x] ' : '[ ] '
    }
    const raw = serializeChildren(child, { ...ctx, listDepth: ctx.listDepth + 1 }).trim()
    if (!raw && !checkbox) continue
    const marker = ordered ? `${index++}. ` : '- '
    const indent = ' '.repeat(marker.length)
    const lines = raw.split('\n')
    const formatted = lines
      .map((line, idx) => (idx === 0 ? `${marker}${checkbox}${line}` : line ? `${indent}${line}` : ''))
      .join('\n')
    items.push(formatted)
  }
  if (!items.length) return ''
  const joined = items.join('\n')
  return ctx.listDepth === 0 ? `\n\n${joined}\n\n` : `\n${joined}\n`
}

function serializeNode(node, ctx) {
  if (!node) return ''
  if (node.type === 'text') {
    if (ctx.inPre) return node.value
    return normalizeInlineSpaces(node.value)
  }
  if (node.type !== 'element') {
    return serializeChildren(node, ctx)
  }

  const tag = node.tag
  if (SKIP_TAGS.has(tag) || isUiNoiseButton(node)) return ''
  if (node.attrs?.hidden !== undefined) return ''

  // KaTeX / MathJax formulas
  if (isMathNode(node)) {
    const tex = extractLatexAnnotation(node)
    if (tex) {
      if (isDisplayMath(node) && !ctx.inTableCell) {
        return `\n\n$$\n${tex}\n$$\n\n`
      }
      return `$${tex}$`
    }
    // Fall through if no LaTeX annotation exists
  }

  // Code blocks
  if (tag === 'pre') {
    const codeNode = findFirst(node, (n) => n.tag === 'code')
    const lang = detectCodeLanguage(node, codeNode)
    const rawCode = collectText(codeNode || node, true)
    if (ctx.inTableCell) return wrapInlineCode(rawCode.replace(/\s+/g, ' ').trim())
    return makeCodeFence(rawCode, lang)
  }

  if (tag === 'code') {
    const raw = collectText(node, true)
    if (!raw) return ''
    if (ctx.inPre) return raw
    return wrapInlineCode(raw.replace(/\r?\n/g, ' '))
  }

  // Tables
  if (tag === 'table') {
    return serializeTable(node, ctx)
  }

  // Headings
  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1])
    const text = serializeChildren(node, { ...ctx, inHeading: true }).replace(/\s+/g, ' ').trim()
    if (!text) return ''
    if (ctx.inTableCell) return `**${text}**`
    return `\n\n${'#'.repeat(level)} ${text}\n\n`
  }

  // Line break & horizontal rule
  if (tag === 'br') return ctx.inTableCell ? '<br>' : '  \n'
  if (tag === 'hr') return ctx.inTableCell ? ' — ' : '\n\n---\n\n'

  // Lists
  if (tag === 'ul' || tag === 'ol') {
    if (ctx.inTableCell) {
      return (node.children || [])
        .filter((c) => c.type === 'element' && c.tag === 'li')
        .map((c) => '• ' + serializeChildren(c, ctx).trim())
        .filter(Boolean)
        .join('<br>')
    }
    return serializeList(node, ctx)
  }

  // Orphan <li> elements produced when partial browser/Electron selection omits the outer <ul>/<ol>
  if (tag === 'li') {
    let checkbox = ''
    const firstInput = (node.children || []).find(
      (c) => c.type === 'element' && c.tag === 'input' && c.attrs?.type === 'checkbox',
    )
    if (firstInput) {
      checkbox = Object.prototype.hasOwnProperty.call(firstInput.attrs, 'checked') ? '[x] ' : '[ ] '
    }
    const raw = serializeChildren(node, { ...ctx, listDepth: ctx.listDepth + 1 }).trim()
    if (!raw && !checkbox) return ''
    if (ctx.inTableCell) return '• ' + checkbox + raw
    const lines = raw.split('\n')
    const formatted = lines
      .map((line, idx) => (idx === 0 ? `- ${checkbox}${line}` : line ? `  ${line}` : ''))
      .join('\n')
    return `\n${formatted}\n`
  }

  // Blockquote
  if (tag === 'blockquote') {
    const inner = serializeChildren(node, ctx).trim()
    if (!inner) return ''
    if (ctx.inTableCell) return inner
    const quoted = inner
      .split('\n')
      .map((line) => (line.trim() ? `> ${line}` : '>'))
      .join('\n')
    return `\n\n${quoted}\n\n`
  }

  // Paragraphs & semantic containers
  if (tag === 'p') {
    const inner = serializeChildren(node, ctx).trim()
    if (!inner) return ''
    return ctx.inTableCell ? inner + '<br>' : `\n\n${inner}\n\n`
  }

  if (tag === 'input' && node.attrs?.type === 'checkbox') return ''

  // Inline emphasis
  if (tag === 'strong' || tag === 'b') {
    const inner = serializeChildren(node, ctx)
    const trimmed = inner.trim()
    if (!trimmed) return ''
    const lead = /^\s/.test(inner) ? ' ' : ''
    const trail = /\s$/.test(inner) ? ' ' : ''
    return `${lead}**${trimmed}**${trail}`
  }

  if (tag === 'em' || tag === 'i') {
    const inner = serializeChildren(node, ctx)
    const trimmed = inner.trim()
    if (!trimmed) return ''
    const lead = /^\s/.test(inner) ? ' ' : ''
    const trail = /\s$/.test(inner) ? ' ' : ''
    return `${lead}*${trimmed}*${trail}`
  }

  if (tag === 'del' || tag === 's' || tag === 'strike') {
    const inner = serializeChildren(node, ctx).trim()
    return inner ? `~~${inner}~~` : ''
  }

  // Links
  if (tag === 'a') {
    const href = (node.attrs?.href || '').trim()
    const label = serializeChildren(node, ctx).replace(/\s+/g, ' ').trim()
    if (!label && !href) return ''
    if (!href || /^javascript:/i.test(href) || href === '#') return label
    const safeHref = href.replace(/\)/g, '%29')
    if (!label || label === href) return `[${href}](${safeHref})`
    return `[${label}](${safeHref})`
  }

  // Images
  if (tag === 'img') {
    const src = (node.attrs?.src || '').trim()
    const alt = (node.attrs?.alt || '').trim()
    if (!src || /^data:image\/svg\+xml/i.test(src)) return alt
    return `![${alt || 'image'}](${src})`
  }

  // ChatGPT / Codex / Antigravity code-block wrapper div containing header + <pre>
  if (tag === 'div' || tag === 'section' || tag === 'article' || tag === 'main' || tag === 'figure' || tag === 'figcaption') {
    // If a wrapper div has a language header child followed directly by <pre>, strip the header UI noise
    const preChild = node.children.find((c) => c.type === 'element' && c.tag === 'pre')
    if (preChild && node.children.length <= 3) {
      const others = node.children.filter((c) => c !== preChild)
      const looksLikeCodeHeader = others.every((c) => {
        if (c.type === 'text') return !c.value.trim()
        const t = collectText(c, false).trim()
        return !t || /^(?:[a-zA-Z0-9_+#.-]{1,20}\s*)?(?:copy(?:\s*code)?|copied!?|复制(?:代码)?|已复制|wrap|plaintext|text)?$/i.test(t)
      })
      if (looksLikeCodeHeader && others.some((c) => c.type === 'element')) {
        const headerText = others
          .map((c) => collectText(c, false).replace(/copy\s*code|copied!?|复制代码|已复制|wrap/gi, '').trim())
          .find((t) => /^[a-zA-Z][a-zA-Z0-9_+#.-]{0,19}$/.test(t))
        const codeNode = findFirst(preChild, (n) => n.tag === 'code')
        const lang = detectCodeLanguage(preChild, codeNode) || (headerText ? headerText.toLowerCase() : '')
        const rawCode = collectText(codeNode || preChild, true)
        return ctx.inTableCell ? wrapInlineCode(rawCode.replace(/\s+/g, ' ').trim()) : makeCodeFence(rawCode, lang)
      }
    }
    const inner = serializeChildren(node, ctx)
    if (!inner.trim()) return ''
    if (ctx.inTableCell) return inner
    // Add block boundary if children contain block content or direct text
    const hasBlock = node.children.some((c) => c.type === 'element' && BLOCK_TAGS.has(c.tag))
    return hasBlock ? `\n\n${inner.trim()}\n\n` : `\n${inner.trim()}\n`
  }

  // Details / Summary
  if (tag === 'details') {
    const inner = serializeChildren(node, ctx).trim()
    return inner ? `\n\n${inner}\n\n` : ''
  }
  if (tag === 'summary') {
    const inner = serializeChildren(node, ctx).trim()
    return inner ? `**${inner}**\n\n` : ''
  }

  // Generic inline/other element (span, label, etc.)
  return serializeChildren(node, ctx)
}

function serializeChildren(node, ctx) {
  return (node.children || []).map((c) => serializeNode(c, ctx)).join('')
}

export function cleanMarkdownOutput(md) {
  return String(md || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, (m) => (m.startsWith('  \n') ? '  \n' : '\n'))
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function htmlToMarkdown(html) {
  const ast = parseHtml(html)
  const raw = serializeNode(ast, { listDepth: 0, inPre: false, inTableCell: false, inHeading: false })
  return cleanMarkdownOutput(raw)
}

function hasSemanticHtml(ast) {
  let found = false
  const walk = (node) => {
    if (found || !node) return
    if (node.type === 'element') {
      if (SEMANTIC_HTML_TAGS.has(node.tag) || isMathNode(node)) {
        found = true
        return
      }
      for (const c of node.children || []) walk(c)
    } else if (node.children) {
      for (const c of node.children) walk(c)
    }
  }
  walk(ast)
  return found
}

function hasRichStructureHtml(ast) {
  let found = false
  const walk = (node) => {
    if (found || !node) return
    if (node.type === 'element') {
      if (['table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'blockquote', 'pre', 'a', 'img', 'math'].includes(node.tag) || isMathNode(node)) {
        found = true
        return
      }
      for (const c of node.children || []) walk(c)
    } else if (node.children) {
      for (const c of node.children) walk(c)
    }
  }
  walk(ast)
  return found
}

/**
 * Convert Unicode box-drawing tables (common in Claude Code / terminal TUIs)
 * into clean GFM Markdown tables while leaving surrounding prose and code untouched.
 */
export function convertBoxTablesInText(text) {
  if (!text || !/[┌╭╔│║]/.test(text)) return { text: text || '', converted: false }
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let converted = false

  const isTopBorder = (l) => /^\s*[┌╭╔][─═┬╦]+?[┐╮╗]\s*$/.test(l)
  const isMidBorder = (l) => /^\s*[├╠][─═┼╬┬┴]+?[┤╣]\s*$/.test(l)
  const isBotBorder = (l) => /^\s*[└╰╚][─═┴╩]+?[┘╯╝]\s*$/.test(l)
  const isRowLine = (l) => /^\s*[│║].*[│║]\s*$/.test(l)

  const splitRow = (l) => {
    const trimmed = l.trim().replace(/^[│║]/, '').replace(/[│║]$/, '')
    return trimmed.split(/[│║]/).map((c) => c.trim().replace(/\|/g, '\\|'))
  }

  let i = 0
  while (i < lines.length) {
    if (!isTopBorder(lines[i])) {
      out.push(lines[i])
      i++
      continue
    }
    // Scan candidate table block until bottom border
    let j = i + 1
    const logicalRows = []
    let currentCells = null
    let closed = false
    while (j < lines.length) {
      const line = lines[j]
      if (isBotBorder(line)) {
        if (currentCells) logicalRows.push(currentCells)
        closed = true
        j++
        break
      }
      if (isMidBorder(line)) {
        if (currentCells) {
          logicalRows.push(currentCells)
          currentCells = null
        }
        j++
        continue
      }
      if (isRowLine(line)) {
        const parts = splitRow(line)
        if (!currentCells) {
          currentCells = parts
        } else if (parts.length === currentCells.length) {
          // Continuation line of wrapped terminal cell
          currentCells = currentCells.map((prev, idx) =>
            [prev, parts[idx]].filter(Boolean).join(' ').trim(),
          )
        } else {
          logicalRows.push(currentCells)
          currentCells = parts
        }
        j++
        continue
      }
      break
    }

    if (closed && logicalRows.length >= 2) {
      const cols = logicalRows.reduce((m, r) => Math.max(m, r.length), 0)
      if (cols >= 2) {
        const fmt = (r) => {
          const copy = r.slice(0, cols)
          while (copy.length < cols) copy.push('')
          return '| ' + copy.join(' | ') + ' |'
        }
        out.push(fmt(logicalRows[0]))
        out.push('| ' + Array.from({ length: cols }, () => '---').join(' | ') + ' |')
        for (let r = 1; r < logicalRows.length; r++) out.push(fmt(logicalRows[r]))
        converted = true
        i = j
        continue
      }
    }
    // Not a clean box table; emit original line
    out.push(lines[i])
    i++
  }

  return { text: out.join('\n'), converted }
}

export function isTerminalApp(appName = '', bundleId = '') {
  const bid = String(bundleId || '').trim().toLowerCase()
  if (bid && TERMINAL_BUNDLE_IDS.has(bid)) return true
  const name = String(appName || '').trim().toLowerCase()
  return TERMINAL_APP_NAMES.some((t) => name === t || name.includes(t))
}

export function looksLikeRawMarkdown(text = '') {
  if (!text) return false
  const hasFence = /(^|\n)```[a-zA-Z0-9_+-]*\n[\s\S]*?\n```/.test(text)
  const hasGfmTable = /(^|\n)\|.+\|\n\|(?:\s*:?-+:?\s*\|)+/.test(text)
  const hasHeadingAndList = /(^|\n)#{1,6}\s+\S/.test(text) && /(^|\n)\s*(?:[-*+]|\d+\.)\s+\S/.test(text)
  return hasFence || hasGfmTable || hasHeadingAndList
}

export function inferSourceLabel({ appName = '', bundleId = '', windowTitle = '', url = '' } = {}) {
  const combined = `${appName} ${bundleId} ${windowTitle} ${url}`.toLowerCase()
  if (combined.includes('chatgpt.com') || combined.includes('chat.openai.com') || /\bchatgpt\b/.test(combined)) {
    return 'ChatGPT'
  }
  if (combined.includes('antigravity')) {
    return 'Antigravity'
  }
  if (combined.includes('codex')) {
    return 'Codex'
  }
  if (combined.includes('claude code') || combined.includes('claude.ai') || /\bclaude\b/.test(combined)) {
    return 'Claude Code'
  }
  if (url) {
    try {
      const host = new URL(url).hostname.replace(/^www\./, '')
      if (host) return host
    } catch {
      // ignore invalid URL
    }
  }
  return String(appName || '').trim() || '桌面剪藏'
}

export function detectMarkdownFeatures(markdown = '') {
  const features = []
  if (/(^|\n)\|[^\n]+\|\n\|(?:\s*:?-{2,}:?\s*\|)+/.test(markdown)) features.push('table')
  if (/(^|\n)`{3,}/.test(markdown)) features.push('code')
  if (/\$\$[\s\S]+?\$\$|(?<!\\)\$(?!\s)[^$\n]+?(?<!\s)\$/.test(markdown)) features.push('math')
  if (/(^|\n)#{1,6}\s+\S/.test(markdown)) features.push('heading')
  if (/(^|\n)\s*(?:[-*+]|\d+\.)\s+\S/.test(markdown)) features.push('list')
  if (/(^|\n)>\s+\S/.test(markdown)) features.push('quote')
  if (/\[[^\]]+\]\(https?:\/\/[^)]+\)/.test(markdown)) features.push('link')
  return features
}

/**
 * Main entry point: selects the best lossless conversion strategy for a captured clip.
 */
export function extractClipContent({
  html = '',
  text = '',
  markdown = '',
  appName = '',
  bundleId = '',
  windowTitle = '',
  url = '',
} = {}) {
  const plainText = String(text || '').replace(/\r\n?/g, '\n').trim()
  const rawHtml = String(html || '').trim()
  const sourceLabel = inferSourceLabel({ appName, bundleId, windowTitle, url })

  // Caller already provided explicit Markdown (e.g. direct edit or paste)
  if (markdown && !rawHtml) {
    const cleaned = cleanMarkdownOutput(markdown)
    return {
      markdown: cleaned,
      plainText: plainText || cleaned,
      strategy: 'plain-markdown',
      features: detectMarkdownFeatures(cleaned),
      sourceLabel,
    }
  }

  // Terminals (Claude Code TUI, Ghostty, iTerm2, Terminal, Warp, etc.):
  // Ignore syntax-colored HTML and preserve plain text + convert Unicode box tables.
  if (isTerminalApp(appName, bundleId) && plainText) {
    const box = convertBoxTablesInText(plainText)
    const cleaned = cleanMarkdownOutput(box.text)
    return {
      markdown: cleaned,
      plainText,
      strategy: box.converted ? 'terminal-box-table' : looksLikeRawMarkdown(cleaned) ? 'plain-markdown' : 'plain-text',
      features: detectMarkdownFeatures(cleaned),
      sourceLabel,
    }
  }

  // Rich HTML from browsers / Electron / WebViews (ChatGPT, Antigravity, Codex)
  if (rawHtml) {
    const ast = parseHtml(rawHtml)
    const rich = hasRichStructureHtml(ast)
    const semantic = rich || hasSemanticHtml(ast)

    // If plainText is already raw Markdown (e.g. user clicked "Copy Markdown") and HTML lacks richer tables/math, keep plainText
    if (plainText && looksLikeRawMarkdown(plainText) && !findFirst(ast, (n) => n.tag === 'table' || isMathNode(n))) {
      const cleaned = cleanMarkdownOutput(plainText)
      return {
        markdown: cleaned,
        plainText,
        strategy: 'plain-markdown',
        features: detectMarkdownFeatures(cleaned),
        sourceLabel,
      }
    }

    if (semantic) {
      const converted = htmlToMarkdown(rawHtml)
      if (converted) {
        return {
          markdown: converted,
          plainText: plainText || converted,
          strategy: 'html-to-md',
          features: detectMarkdownFeatures(converted),
          sourceLabel,
        }
      }
    }
  }

  // Plain-text fallback (also handles Unicode box tables pasted from anywhere)
  const box = convertBoxTablesInText(plainText)
  const cleaned = cleanMarkdownOutput(box.text)
  return {
    markdown: cleaned,
    plainText,
    strategy: box.converted ? 'terminal-box-table' : looksLikeRawMarkdown(cleaned) ? 'plain-markdown' : 'plain-text',
    features: detectMarkdownFeatures(cleaned),
    sourceLabel,
  }
}
