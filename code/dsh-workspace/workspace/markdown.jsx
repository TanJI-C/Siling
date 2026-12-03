import React, { useMemo } from 'react'
import MarkdownIt from 'markdown-it'
import katex from 'katex'
const md = new MarkdownIt({ html: false })
const esc = md.utils.escapeHtml
md.renderer.rules.link_open = (tokens, i) => {
  const href = tokens[i].attrGet('href')
  return /^https?:\/\//i.test(href)
    ? '<a target="_blank" rel="noreferrer" href="' + esc(href) + '">'
    : '<span>'
}
md.renderer.rules.link_close = (tokens, i) => {
  let n = i
  while (n >= 0 && tokens[n].type !== 'link_open') n--
  return /^https?:\/\//i.test(tokens[n]?.attrGet('href') || '') ? '</a>' : '</span>'
}
md.renderer.rules.image = (tokens, i, _, env) => {
  const t = tokens[i],
    path = t.attrGet('src') || '',
    alt = esc(t.content || '论文插图')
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
export function Markdown({ text, asset }) {
  const { html, metadata } = useMemo(() => {
    const body = text || '',
      front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)
    return { html: md.render(front ? body.slice(front[0].length) : body, { asset }), metadata: front?.[1] }
  }, [text, asset])
  return (
    <>
      {metadata && (
        <details className="rd-block">
          <summary>Metadata</summary>
          <pre className="rd-original">{metadata}</pre>
        </details>
      )}
      <article className="lw-md" dangerouslySetInnerHTML={{ __html: html }} />
    </>
  )
}
