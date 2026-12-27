import React, { useId, useMemo, useRef } from 'react'
import MarkdownIt from 'markdown-it'
import katex from 'katex'
import { journalWiki } from './journal-links.mjs'
import {
  isFenceClosed,
  isMermaidLanguage,
  renderMermaidPlaceholderHtml,
  useMermaidDiagrams,
} from './mermaid-host.mjs'
const md = new MarkdownIt({ html: false }).use(journalWiki)
// Rendered blocks keep local line numbers for click-to-edit positioning.
md.core.ruler.after('block', 'journal_source_lines', (state) => {
  if (state.env?.lineOffset == null) return
  for (const token of state.tokens) {
    if (token.map && token.block && token.nesting >= 0 && token.tag)
      token.attrSet('data-journal-line', String(token.map[0] + 1 + state.env.lineOffset))
  }
})
const esc = md.utils.escapeHtml
function journalOpen(env, raw) {
  const link = env?.journal?.links?.[raw]
  if (link?.kind === 'asset')
    return '<a target="_blank" rel="noreferrer" href="' + esc(env.journal.asset(link.id)) + '">'
  if (link?.kind === 'doc' || link?.kind === 'note')
    return '<a href="#journal-document" data-journal-ref="' + esc(raw) + '">'
  return null
}
function openLink(href, env) {
  return (
    journalOpen(env, href) ||
    (/^https?:\/\//i.test(href) ? '<a target="_blank" rel="noreferrer" href="' + esc(href) + '">' : '<span>')
  )
}
md.renderer.rules.link_open = (tokens, i, _, env) => openLink(tokens[i].attrGet('href'), env)
md.renderer.rules.link_close = (tokens, i, _, env) => {
  let n = i - 1
  while (n >= 0 && tokens[n].type !== 'link_open') n--
  return openLink(tokens[n]?.attrGet('href') || '', env) === '<span>' ? '</span>' : '</a>'
}
md.renderer.rules.journal_wiki = (tokens, i, _, env) => {
  const { meta, content } = tokens[i],
    link = env.journal.links[meta.target]
  if (meta.image && link?.image)
    return '<img loading="lazy" alt="' + esc(content) + '" src="' + esc(env.journal.asset(link.id)) + '">'
  const tag = openLink(meta.target, env)
  return tag + esc(content) + (tag === '<span>' ? '</span>' : '</a>')
}
md.renderer.rules.image = (tokens, i, _, env) => {
  const t = tokens[i],
    path = t.attrGet('src') || '',
    alt = esc(t.content || '插图')
  const img = env.journal?.links?.[path]
  if (env.journal && /^https?:\/\//i.test(path)) {
    return '<img loading="lazy" referrerpolicy="no-referrer" alt="' + alt + '" src="' + esc(path) + '">'
  }
  if (img?.image) return '<img loading="lazy" alt="' + alt + '" src="' + esc(env.journal.asset(img.id)) + '">'
  if (!env?.asset || !path || /[\\:\0]/.test(path) || path.startsWith('/') || path.split('/').includes('..'))
    return alt
  return (
    '<img loading="lazy" alt="' +
    alt +
    '" src="' +
    esc(env.asset + '&image=' + encodeURIComponent(path)) +
    '">'
  )
}
md.inline.ruler.before('escape', 'math', (s, silent) => {
  const a = s.pos,
    mark = s.src.startsWith('$$', a)
      ? '$$'
      : s.src[a] === '$'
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
  if (!silent) {
    const t = s.push('math', '', 0)
    t.content = s.src.slice(a + mark.length, b)
    t.block = mark === '$$' || mark === '\\['
  }
  s.pos = b + endMark.length
  return true
})
md.renderer.rules.math = (tokens, i) =>
  katex.renderToString(tokens[i].content, {
    output: 'mathml',
    displayMode: tokens[i].block,
    throwOnError: false,
    trust: false,
    maxSize: 20,
  })
const defaultFenceRule =
  md.renderer.rules.fence || ((tokens, i, options, env, self) => self.renderToken(tokens, i, options))
md.renderer.rules.fence = (tokens, i, options, env, self) => {
  const token = tokens[i]
  const lang = ((token.info || '').trim().split(/\s+/)[0] || '')
  if (isMermaidLanguage(lang)) {
    const pending = Boolean(env?.streaming && !isFenceClosed(env?.rawSource, tokens, i))
    return renderMermaidPlaceholderHtml(token.content || '', { escapeHtml: esc, lang, pending })
  }
  return defaultFenceRule(tokens, i, options, env, self)
}
const frontmatter = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/

// Index block boundaries once. Rendering including KaTeX and attachments is deferred
// until CodeMirror mounts the individual block in its viewport.
export function journalBlocks(text) {
  const front = frontmatter.exec(text)
  const offset = front ? front[0].split('\n').length - 1 : 0
  const env = {},
    tokens = [],
    blocks = []
  if (front) blocks.push({ kind: 'metadata', start: 0, end: front[0].trimEnd().split('\n').length })
  md.block.parse(front ? text.slice(front[0].length) : text, md, env, tokens)
  let list = null
  for (const token of tokens) {
    if (token.level === 0 && /^(ordered|bullet)_list_open$/.test(token.type)) {
      list = { next: token.type === 'ordered_list_open' ? Number(token.attrGet('start') || 1) : null }
    } else if (token.level === 0 && /^(ordered|bullet)_list_close$/.test(token.type)) {
      list = null
    } else if (list && token.level === 1 && token.type === 'list_item_open') {
      blocks.push({
        kind: 'list_item',
        start: token.map[0],
        end: token.map[1],
        ordinal: list.next == null ? null : list.next++,
      })
    } else if (token.level === 0 && token.map && token.type !== 'inline') {
      blocks.push({ kind: token.type, start: token.map[0], end: token.map[1] })
    }
  }
  if (offset)
    for (const block of blocks) {
      if (block.kind !== 'metadata') {
        block.start += offset
        block.end += offset
      }
    }
  return { blocks, references: env.references }
}
export function journalBlockHTML(source, kind, journal, references, ordinal) {
  if (kind === 'metadata') return '<pre>' + esc(source) + '</pre>'
  const env = { journal, references, lineOffset: 0 }
  if (ordinal != null) {
    const tokens = md.parse(source, env)
    if (tokens[0]?.type === 'ordered_list_open') tokens[0].attrSet('start', String(ordinal))
    return md.renderer.render(tokens, md.options, env)
  }
  return md.render(source, env)
}
export function Markdown({ text, asset, journal, outline = false }) {
  const prefix = useId()
  const hostRef = useRef(null)
  const { html, metadata, sections } = useMemo(() => {
    const body = text || '',
      front = frontmatter.exec(body)
    const env = { asset, journal }
    const tokens = md.parse(front ? body.slice(front[0].length) : body, env)
    const sections = []
    if (outline) {
      tokens.forEach((token, index) => {
        if (token.type !== 'heading_open' || !['h1', 'h2', 'h3'].includes(token.tag)) return
        const id = prefix + '-section-' + index
        token.attrSet('id', id)
        token.attrSet('tabindex', '-1')
        const title = tokens[index + 1].children?.map((part) => part.content).join('') || tokens[index + 1].content
        sections.push({ id, title, level: token.tag })
      })
    }
    return {
      html: md.renderer.render(tokens, md.options, env),
      metadata: front?.[1],
      sections,
    }
  }, [text, asset, journal, outline, prefix])
  useMermaidDiagrams(hostRef, html)
  return (
    <>
      {sections.length >= 4 && (
        <details className="lw-outline">
          <summary>章节目录 · {sections.length}</summary>
          <nav aria-label="文档章节">
            {sections.map(({ id, title, level }) => (
              <button key={id} data-level={level} onClick={(event) => {
                event.currentTarget.closest('details').open = false
                const heading = document.getElementById(id)
                heading?.focus({ preventScroll: true })
                heading?.scrollIntoView({ block: 'start' })
              }}>{title}</button>
            ))}
          </nav>
        </details>
      )}
      {metadata && (
        <details className="rd-block">
          <summary>Metadata</summary>
          <pre className="rd-original">{metadata}</pre>
        </details>
      )}
      <article
        ref={hostRef}
        className="lw-md"
        onClick={
          journal &&
          ((event) => {
            const link = event.target.closest('[data-journal-ref]')
            if (link) {
              event.preventDefault()
              journal.open(journal.links[link.dataset.journalRef])
            }
          })
        }
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </>
  )
}
