export const WIKI_LINK_PREFIX = '#journal-wiki:'
export const WIKI_IMAGE_PREFIX = '#journal-wiki-img:'

function encodeWikiTarget(target) {
  return encodeURIComponent(target).replace(/[()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

function decodeWikiTarget(encoded) {
  try {
    return decodeURIComponent(encoded)
  } catch {
    return encoded
  }
}

function escapeBracketText(text) {
  return text.replace(/([\\[\]])/g, '\\$1')
}

function unescapeMdText(text) {
  return text.replace(/\\([\\`*_{}[\]()#+\-.!~|])/g, '$1')
}

function transformOutsideCode(markdown, replacer) {
  const lines = String(markdown ?? '').split(/(\r?\n)/)
  let inFence = ''
  let out = ''
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i]
    const nl = lines[i + 1] || ''
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      if (!inFence) inFence = fence[1][0]
      else if (fence[1][0] === inFence && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)) inFence = ''
      out += line + nl
      continue
    }
    if (inFence) {
      out += line + nl
      continue
    }
    // Split out inline code spans so code examples stay untouched.
    let segment = ''
    let cursor = 0
    for (const match of line.matchAll(/(`+)([\s\S]*?)\1/g)) {
      if (match.index > cursor) segment += replacer(line.slice(cursor, match.index))
      segment += match[0]
      cursor = match.index + match[0].length
    }
    if (cursor < line.length) segment += replacer(line.slice(cursor))
    out += segment + nl
  }
  return out
}

/**
 * Convert Obsidian-style [[target|alias]] and ![[image]] syntax into standard
 * fragment links/images so Milkdown Crepe parses and renders them natively.
 */
export function mdToCrepe(markdown) {
  return transformOutsideCode(markdown, (chunk) =>
    chunk.replace(/(!?)\[\[([^\]\n]+)\]\]/g, (_full, bang, inner) => {
      const pipe = inner.search(/(?<!\\)\||\\\|/)
      let target = inner
      let alias
      if (pipe >= 0) {
        const escapedPipe = inner.slice(pipe, pipe + 2) === '\\|'
        target = inner.slice(0, pipe)
        alias = inner.slice(pipe + (escapedPipe ? 2 : 1))
      }
      target = target.trim()
      if (!target) return _full
      const encoded = encodeWikiTarget(target)
      if (bang === '!') {
        const alt = escapeBracketText(alias !== undefined && alias !== '' ? alias : target)
        return `![${alt}](${WIKI_IMAGE_PREFIX}${encoded})`
      }
      const label = escapeBracketText(alias !== undefined && alias !== '' ? alias : target)
      return `[${label}](${WIKI_LINK_PREFIX}${encoded})`
    }),
  )
}

/**
 * Convert Crepe-serialized Markdown back into canonical repository Markdown,
 * restoring [[wikilinks]], ![[wiki-images]], and user-typed [[...]] references.
 */
export function crepeToMd(markdown, { lineBreak = '\n' } = {}) {
  let text = transformOutsideCode(markdown, (chunk) => {
    let next = chunk.replace(
      /!\[((?:\\.|[^\]\n])*)\]\(#journal-wiki-img:([^\s)\n]+)(?:\s+("[^"]*"|'[^']*'))?\)/g,
      (full, rawAlt, encodedTarget, title) => {
        const target = decodeWikiTarget(encodedTarget)
        const cleanAlt = unescapeMdText(rawAlt)
        if (title) return full
        // Preserve Milkdown image resize ratio syntax if the user resized a wiki image.
        if (/\|\d+\.\d{2}$/.test(cleanAlt)) return full
        if (!cleanAlt || cleanAlt === target) return `![[${target}]]`
        return `![[${target}|${cleanAlt}]]`
      },
    )
    next = next.replace(
      /\[((?:\\.|[^\]\n])*)\]\(#journal-wiki:([^\s)\n]+)(?:\s+("[^"]*"|'[^']*'))?\)/g,
      (_full, rawLabel, encodedTarget) => {
        const target = decodeWikiTarget(encodedTarget)
        const cleanLabel = unescapeMdText(rawLabel)
        if (!cleanLabel || cleanLabel === target) return `[[${target}]]`
        return `[[${target}|${cleanLabel}]]`
      },
    )
    // If the user typed [[Note]] or ![[img.png]] literally inside WYSIWYG mode,
    // remark-stringify escapes the brackets; restore canonical wiki syntax.
    next = next.replace(/(!?)\\\[\\\[([^\]\n]+)\\\]\\\]/g, (_full, bang, inner) => {
      return `${bang}[[${unescapeMdText(inner)}]]`
    })
    return next
  })

  if (text === '\n' || text === '\r\n') text = ''
  if (lineBreak === '\r\n') text = text.replace(/\r?\n/g, '\r\n')
  return text
}

export function resolveJournalImageUrl(url, journal) {
  if (!url || typeof url !== 'string') return url
  let raw = url
  if (url.startsWith(WIKI_IMAGE_PREFIX)) {
    raw = decodeWikiTarget(url.slice(WIKI_IMAGE_PREFIX.length))
  }
  const links = journal?.links || {}
  const link = links[raw] || links[encodeURI(raw)] || links[decodeWikiTarget(raw)]
  if (link?.image && journal?.asset) return journal.asset(link.id)
  if (/^https?:\/\//i.test(raw)) return raw
  return url
}

export function resolveJournalLink(href, journal) {
  if (!href || typeof href !== 'string') return null
  const isWiki = href.startsWith(WIKI_LINK_PREFIX)
  const raw = isWiki ? decodeWikiTarget(href.slice(WIKI_LINK_PREFIX.length)) : href
  const links = journal?.links || {}
  const dest = links[raw] || links[encodeURI(raw)] || links[decodeWikiTarget(raw)] || null
  return { raw, dest, isWiki }
}

export function normalizeHeadingText(text) {
  return String(text || '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/\\([^\s])/g, '$1')
    .replace(/[*_`]/g, '')
    .trim()
}
