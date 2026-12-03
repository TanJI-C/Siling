import React, { useMemo } from 'react'
import MarkdownIt from 'markdown-it'
import katex from 'katex'
import { journalWiki } from './journal-links.mjs'
const md = new MarkdownIt({ html: false }).use(journalWiki)
// Attach source lines only to blocks in the journal's synchronized preview.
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
export function Markdown({ text, asset, journal, sourceLines = false }) {
  const { html, metadata } = useMemo(() => {
    const body = text || '',
      front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)
    return {
      html: md.render(front ? body.slice(front[0].length) : body, {
        asset,
        journal,
        lineOffset: sourceLines ? (front?.[0].split('\n').length || 1) - 1 : undefined,
      }),
      metadata: front?.[1],
    }
  }, [text, asset, journal, sourceLines])
  return (
    <>
      {metadata && (
        <details className="rd-block">
          <summary>Metadata</summary>
          <pre className="rd-original">{metadata}</pre>
        </details>
      )}
      <article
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
