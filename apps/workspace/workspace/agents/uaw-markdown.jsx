/**
 * High-Craft Markdown Renderer for Unified Agent Workspace.
 *
 * Features:
 * - GFM tables, lists, blockquotes, images, strikethrough
 * - KaTeX inline ($...$, \(...\)) and display ($$...$$, \[...\]) math
 * - Code blocks with language header, lightweight syntax highlighting & one-click Copy
 * - Automatic clickable detection for web links, `file://` URLs, and local `path/file.ext:line` code locations
 */

import React, { useCallback, useMemo, useRef } from 'react'
import MarkdownIt from 'markdown-it'
import katex from 'katex'
import { parseFileLocation } from './uaw-api.mjs'
import { extractFileTriggerPayload, formatFileHref, formatLineSuffix } from './uaw-file-link-helpers.mjs'
import { isSafePreviewImageSrc } from './uaw-image-preview.mjs'
import {
  isFenceClosed,
  isMermaidLanguage,
  renderMermaidPlaceholderHtml,
  useMermaidDiagrams,
} from '../shared/mermaid-host.mjs'

const KEYWORDS =
  /\b(async|await|break|case|catch|class|const|continue|def|default|delete|do|elif|else|enum|export|extends|false|finally|fn|for|from|func|function|if|impl|import|in|interface|let|match|mod|mut|new|nil|None|null|package|pass|private|pub|public|raise|readonly|return|self|static|struct|super|switch|this|throw|trait|true|True|False|try|type|typeof|undefined|use|var|void|while|with|yield)\b/g

function highlightCode(rawCode, lang = '') {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const l = String(lang || '').toLowerCase()
  if (!rawCode || rawCode.length > 40_000 || l === 'text' || l === 'txt') {
    return esc(rawCode)
  }

  // Tokenize comments and strings first so keywords inside them are not highlighted
  const tokenRe =
    /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g
  let out = ''
  let last = 0
  let m
  while ((m = tokenRe.exec(rawCode)) !== null) {
    const before = rawCode.slice(last, m.index)
    out += highlightPlainSegment(esc(before), l)
    const tok = m[0]
    const isComment = tok.startsWith('//') || tok.startsWith('/*') || (tok.startsWith('#') && !['css', 'html'].includes(l))
    out += `<span class="${isComment ? 'uaw-tok-comment' : 'uaw-tok-str'}">${esc(tok)}</span>`
    last = m.index + tok.length
  }
  out += highlightPlainSegment(esc(rawCode.slice(last)), l)
  return out
}

function highlightPlainSegment(escaped, lang) {
  if (lang === 'diff') {
    return escaped
      .split('\n')
      .map((line) => {
        if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="uaw-diff-add">${line}</span>`
        if (line.startsWith('-') && !line.startsWith('---')) return `<span class="uaw-diff-del">${line}</span>`
        if (line.startsWith('@@')) return `<span class="uaw-diff-hunk">${line}</span>`
        return line
      })
      .join('\n')
  }
  return escaped
    .replace(KEYWORDS, '<span class="uaw-tok-kw">$1</span>')
    .replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="uaw-tok-num">$1</span>')
}

function buildRenderer() {
  const md = new MarkdownIt({
    html: false,
    linkify: true,
    breaks: true,
    typographer: false,
  })
  // Allow `file://` and relative file paths to reach our sanitized `link_open` rule
  // so agent-emitted `[file.js](file:///abs/path#L10)` or `[doc.md](docs/doc.md)` links become clickable preview chips.
  md.validateLink = (url) => {
    const trimmed = String(url || '').trim()
    return (
      /^(https?:|mailto:|file:|#|\/|\.)/i.test(trimmed) ||
      isSafePreviewImageSrc(trimmed) ||
      Boolean(parseFileLocation(trimmed))
    )
  }

  const esc = md.utils.escapeHtml

  // KaTeX inline & block math rule
  md.inline.ruler.before('escape', 'uaw_math', (s, silent) => {
    const a = s.pos
    const mark = s.src.startsWith('$$', a)
      ? '$$'
      : s.src[a] === '$' && s.src[a + 1] !== ' ' && s.src[a + 1] !== '$'
        ? '$'
        : s.src.startsWith('\\(', a)
          ? '\\('
          : s.src.startsWith('\\[', a)
            ? '\\['
            : null
    if (!mark) return false
    const endMark = mark === '\\(' ? '\\)' : mark === '\\[' ? '\\]' : mark
    const b = s.src.indexOf(endMark, a + mark.length)
    if (b <= a + mark.length) return false
    const inner = s.src.slice(a + mark.length, b)
    if (mark === '$' && (/\n/.test(inner) || inner.endsWith(' '))) return false
    if (!silent) {
      const t = s.push('uaw_math', '', 0)
      t.content = inner
      t.block = mark === '$$' || mark === '\\['
    }
    s.pos = b + endMark.length
    return true
  })

  md.renderer.rules.uaw_math = (tokens, i) => {
    const html = katex.renderToString(tokens[i].content, {
      output: 'mathml',
      displayMode: tokens[i].block,
      throwOnError: false,
      trust: false,
      maxSize: 20,
    })
    return tokens[i].block ? `<div class="uaw-math-block">${html}</div>` : `<span class="uaw-math-inline">${html}</span>`
  }

  // Links: distinguish http(s) web links vs clickable local file:line references
  md.renderer.rules.link_open = (tokens, i) => {
    const href = tokens[i].attrGet('href') || ''
    if (/^https?:\/\//i.test(href)) {
      return `<a class="uaw-ext-link" href="${esc(href)}" target="_blank" rel="noreferrer">`
    }
    const loc = parseFileLocation(href)
    if (loc) {
      const lineAttr = loc.line ? ` data-uaw-line="${loc.line}"` : ''
      const endAttr = loc.endLine ? ` data-uaw-end-line="${loc.endLine}"` : ''
      const safeFileHref = formatFileHref(loc)
      const hrefOrRole = safeFileHref ? `href="${esc(safeFileHref)}"` : 'role="link" tabindex="0"'
      const lineSuffix = formatLineSuffix(loc.line, loc.endLine)
      const tip = `点击预览：${loc.filePath}${lineSuffix}（右键复制路径 / 在 Finder 中打开）`
      return `<a class="uaw-file-link" ${hrefOrRole} data-uaw-file="${esc(loc.filePath)}"${lineAttr}${endAttr} title="${esc(tip)}">`
    }
    return `<span class="uaw-plain-link">`
  }
  md.renderer.rules.link_close = (tokens, i) => {
    let n = i - 1
    while (n >= 0 && tokens[n].type !== 'link_open') n--
    const href = tokens[n]?.attrGet('href') || ''
    if (/^https?:\/\//i.test(href) || parseFileLocation(href)) return '</a>'
    return '</span>'
  }

  // Inline code spans: upgrade recognizable file paths / code locations into clickable chips
  md.renderer.rules.code_inline = (tokens, i) => {
    const content = tokens[i].content || ''
    const loc = parseFileLocation(content)
    if (loc && (content.includes('/') || loc.line)) {
      const lineAttr = loc.line ? ` data-uaw-line="${loc.line}"` : ''
      const endAttr = loc.endLine ? ` data-uaw-end-line="${loc.endLine}"` : ''
      const tip = `打开文件预览：${content}（右键复制路径 / 在 Finder 中打开）`
      return `<button type="button" class="uaw-code-loc" data-uaw-file="${esc(loc.filePath)}"${lineAttr}${endAttr} title="${esc(tip)}">${esc(content)}</button>`
    }
    return `<code class="uaw-inline-code">${esc(content)}</code>`
  }

  // Fenced code blocks with language badge + Copy button (Mermaid routed to lazy SVG renderer)
  md.renderer.rules.fence = (tokens, i, _options, env) => {
    const token = tokens[i]
    const info = (token.info || '').trim()
    const lang = info.split(/\s+/)[0] || ''
    const raw = token.content || ''
    if (isMermaidLanguage(lang)) {
      const pending = Boolean(env?.streaming && !isFenceClosed(env?.rawSource, tokens, i))
      return renderMermaidPlaceholderHtml(raw, { escapeHtml: esc, lang, pending })
    }
    const encoded = encodeURIComponent(raw)
    const highlighted = highlightCode(raw, lang)
    return (
      `<div class="uaw-codeblock" data-lang="${esc(lang || 'text')}">` +
      `<div class="uaw-codeblock-head">` +
      `<span class="uaw-codeblock-lang">${esc(lang || 'code')}</span>` +
      `<button type="button" class="uaw-code-copy" data-copy-code="${encoded}">复制</button>` +
      `</div>` +
      `<pre><code>${highlighted}</code></pre>` +
      `</div>`
    )
  }

  // Wrap GFM tables in a horizontal scroll container so wide tables stay readable
  const defaultTableOpen =
    md.renderer.rules.table_open || ((tokens, i, options, env, self) => self.renderToken(tokens, i, options))
  const defaultTableClose =
    md.renderer.rules.table_close || ((tokens, i, options, env, self) => self.renderToken(tokens, i, options))
  md.renderer.rules.table_open = (tokens, i, options, env, self) =>
    `<div class="uaw-table-wrap">${defaultTableOpen(tokens, i, options, env, self)}`
  md.renderer.rules.table_close = (tokens, i, options, env, self) =>
    `${defaultTableClose(tokens, i, options, env, self).trimEnd()}</div>\n`

  // Safe image rendering
  md.renderer.rules.image = (tokens, i) => {
    const t = tokens[i]
    const src = t.attrGet('src') || ''
    const alt = esc(t.content || 'image')
    if (isSafePreviewImageSrc(src)) {
      return `<img class="uaw-md-img" loading="lazy" referrerpolicy="no-referrer" alt="${alt}" src="${esc(src)}" />`
    }
    return `<span class="uaw-img-fallback">[图片: ${alt}]</span>`
  }

  return md
}

const uawMd = buildRenderer()
const MAX_MD_HTML_CACHE = 64
const _mdHtmlCache = new Map()

function renderMarkdownCached(raw, streaming = false) {
  const str = String(raw || '')
  if (!str) return ''
  if (streaming || str.length > 24_000) return uawMd.render(str, { streaming, rawSource: str })
  const hit = _mdHtmlCache.get(str)
  if (hit !== undefined) {
    _mdHtmlCache.delete(str)
    _mdHtmlCache.set(str, hit)
    return hit
  }
  const html = uawMd.render(str, { streaming: false })
  _mdHtmlCache.set(str, html)
  while (_mdHtmlCache.size > MAX_MD_HTML_CACHE) {
    const oldest = _mdHtmlCache.keys().next().value
    if (oldest === undefined) break
    _mdHtmlCache.delete(oldest)
  }
  return html
}

export function renderUawMarkdownHtml(raw, streaming = false) {
  return renderMarkdownCached(raw, streaming)
}

export const UawMarkdown = React.memo(function UawMarkdown({ text = '', onOpenFile, streaming = false }) {
  const hostRef = useRef(null)
  const html = useMemo(() => renderMarkdownCached(text, streaming), [text, streaming])
  useMermaidDiagrams(hostRef, html, { streaming })

  const handleClick = useCallback(
    (event) => {
      const copyBtn = event.target.closest?.('[data-copy-code]')
      if (copyBtn) {
        event.preventDefault()
        const raw = decodeURIComponent(copyBtn.getAttribute('data-copy-code') || '')
        navigator.clipboard?.writeText(raw).then(() => {
          copyBtn.textContent = '已复制'
          setTimeout(() => {
            if (copyBtn.isConnected) copyBtn.textContent = '复制'
          }, 1400)
        }).catch(() => {})
        return
      }

      const fileTrigger = event.target.closest?.('[data-uaw-file]')
      if (fileTrigger) {
        if (fileTrigger.tagName === 'A') event.preventDefault()
        if (onOpenFile) {
          const payload = extractFileTriggerPayload(fileTrigger)
          if (payload) {
            event.preventDefault()
            onOpenFile(payload)
          }
        }
      }
    },
    [onOpenFile],
  )

  const handleKeyDown = useCallback(
    (event) => {
      if (event.key !== 'Enter') return
      const fileTrigger = event.target.closest?.('a[data-uaw-file]:not([href])')
      if (!fileTrigger || !onOpenFile) return
      const payload = extractFileTriggerPayload(fileTrigger)
      if (!payload) return
      event.preventDefault()
      onOpenFile(payload)
    },
    [onOpenFile],
  )

  return (
    <div
      ref={hostRef}
      className={'uaw-md' + (streaming ? ' is-streaming' : '')}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
})
