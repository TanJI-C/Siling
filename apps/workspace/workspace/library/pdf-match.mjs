// Pure citation URL parsing, PDF text normalization, and fuzzy block/span matching.

export const CITATION_ORIGIN = 'https://pdf.local'
export const CITATION_PATH = '/cite'

export function parseBlockSpec(raw) {
  if (!raw) return []
  const out = new Set()
  for (const part of String(raw).split(',')) {
    const trimmed = part.trim()
    const range = /^(\d+)\s*[-–—]\s*(\d+)$/.exec(trimmed)
    if (range) {
      const a = Number(range[1])
      const b = Number(range[2])
      if (a >= 1 && b >= a && b - a <= 16) {
        for (let i = a; i <= b; i++) out.add(i)
      }
      continue
    }
    const single = /^b?(\d+)$/i.exec(trimmed)
    if (single) {
      const n = Number(single[1])
      if (n >= 1 && n <= 9999) out.add(n)
    }
  }
  return [...out].sort((a, b) => a - b)
}

export function parseCitationHref(href) {
  if (!href || typeof href !== 'string') return null
  let url
  try {
    url = new URL(href)
  } catch {
    return null
  }
  if (url.origin !== CITATION_ORIGIN || url.pathname !== CITATION_PATH) return null
  const rawPage = url.searchParams.get('p') ?? url.searchParams.get('page')
  const page = Number(rawPage)
  if (!Number.isInteger(page) || page < 1 || page > 99999) return null
  const blocks = parseBlockSpec(url.searchParams.get('b') ?? url.searchParams.get('block') ?? '')
  const quote = (url.searchParams.get('q') ?? url.searchParams.get('quote') ?? '').trim().slice(0, 600)
  return { page, blocks, quote }
}

export function formatCitationHref({ page, blocks = [], quote = '' }) {
  const params = new URLSearchParams()
  params.set('p', String(page))
  if (blocks.length === 1) params.set('b', String(blocks[0]))
  else if (blocks.length > 1) params.set('b', blocks.join(','))
  if (quote && quote.trim()) params.set('q', quote.trim().slice(0, 180))
  return `${CITATION_ORIGIN}${CITATION_PATH}?${params.toString()}`
}

export function normalizePdfSelection(raw) {
  const text = String(raw || '')
    .replace(/\u00ad|\u200b/g, '')
    .replace(/\r\n?/g, '\n')
  // De-hyphenate words split across PDF lines and unwrap soft line breaks.
  const paragraphs = text.split(/\n[ \t]*\n+/)
  return paragraphs
    .map((para) => {
      const lines = para
        .split('\n')
        .map((line) => line.replace(/[ \t]+/g, ' ').trim())
        .filter(Boolean)
      let joined = ''
      for (const line of lines) {
        if (!joined) {
          joined = line
        } else if (/[A-Za-z]-$/.test(joined) && /^[a-z]/.test(line)) {
          joined = joined.slice(0, -1) + line
        } else if (/[\p{Script=Han}]$/u.test(joined) && /^[\p{Script=Han}]/u.test(line)) {
          joined += line
        } else {
          joined += ' ' + line
        }
      }
      return joined
    })
    .filter(Boolean)
    .join('\n\n')
    .trim()
}

export function normalizeForMatch(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\u00ad|\u200b/g, '')
    .replace(/([a-z])-\s+([a-z])/g, '$1$2')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function compactMatch(text) {
  return normalizeForMatch(text).replace(/\s+/g, '')
}

function tokenize(normText) {
  if (!normText) return []
  const tokens = []
  for (const part of normText.split(' ')) {
    if (!part) continue
    if (/[\p{Script=Han}]/u.test(part)) {
      if (part.length === 1) tokens.push(part)
      else {
        for (let i = 0; i < part.length - 1; i++) tokens.push(part.slice(i, i + 2))
      }
    } else if (part.length >= 2) {
      tokens.push(part)
    }
  }
  return tokens
}

function tokenOverlapScore(queryTokens, candidateSet) {
  if (!queryTokens.length || !candidateSet.size) return 0
  let hits = 0
  for (const t of queryTokens) {
    if (candidateSet.has(t)) hits++
  }
  return hits / queryTokens.length
}

/**
 * Locate the best-matching block(s) on a page for a quote string.
 * Returns { blocks: number[], score: number } or null.
 */
export function findMatchingBlocks(blocks, quote) {
  if (!Array.isArray(blocks) || !blocks.length) return null
  const normQ = normalizeForMatch(quote)
  const compactQ = normQ.replace(/\s+/g, '')
  if (compactQ.length < 3) return null

  // 1. Direct normalized substring match against a single block
  let exactHits = []
  for (const block of blocks) {
    const compactB = compactMatch(block.text)
    if (!compactB) continue
    if (compactB.includes(compactQ)) {
      // Prefer tighter blocks over giant merged blocks
      const tightness = Math.min(1, compactQ.length / Math.max(compactB.length, 1))
      exactHits.push({ b: block.b, score: 1 + tightness * 0.25 })
    }
  }
  if (exactHits.length) {
    exactHits.sort((a, b) => b.score - a.score)
    return { blocks: [exactHits[0].b], score: 1 }
  }

  // 2. Check adjacent block pairs (quote spanning two consecutive blocks)
  for (let i = 0; i < blocks.length - 1; i++) {
    const combined = compactMatch(blocks[i].text + ' ' + blocks[i + 1].text)
    if (combined.includes(compactQ)) {
      return { blocks: [blocks[i].b, blocks[i + 1].b], score: 0.96 }
    }
  }

  // 3. Fuzzy token overlap scoring
  const qTokens = tokenize(normQ)
  if (!qTokens.length) return null
  let best = null
  for (const block of blocks) {
    const bTokens = new Set(tokenize(normalizeForMatch(block.text)))
    const score = tokenOverlapScore(qTokens, bTokens)
    if (score >= 0.42 && (!best || score > best.score)) {
      best = { blocks: [block.b], score }
    }
  }
  if (best) return best

  // 4. Adjacent pair fuzzy fallback
  for (let i = 0; i < blocks.length - 1; i++) {
    const bTokens = new Set(tokenize(normalizeForMatch(blocks[i].text + ' ' + blocks[i + 1].text)))
    const score = tokenOverlapScore(qTokens, bTokens)
    if (score >= 0.55 && (!best || score > best.score)) {
      best = { blocks: [blocks[i].b, blocks[i + 1].b], score }
    }
  }
  return best
}

/**
 * Find the exact range of PDF.js TextLayer span indices matching a quote on a page.
 * Returns array of span indices to highlight.
 */
export function findMatchingSpanIndices(itemsStr, quote) {
  if (!Array.isArray(itemsStr) || !itemsStr.length) return []
  const compactQ = compactMatch(quote)
  if (compactQ.length < 3) return []

  // Build compacted page text with back-pointer from each character to its span index.
  const chars = []
  const owners = []
  for (let i = 0; i < itemsStr.length; i++) {
    const norm = compactMatch(itemsStr[i])
    for (let j = 0; j < norm.length; j++) {
      chars.push(norm[j])
      owners.push(i)
    }
  }
  const haystack = chars.join('')
  if (!haystack) return []

  // 1. Direct compacted substring match
  let pos = haystack.indexOf(compactQ)
  if (pos >= 0) {
    const indices = new Set()
    for (let k = pos; k < pos + compactQ.length && k < owners.length; k++) {
      indices.add(owners[k])
    }
    return [...indices].sort((a, b) => a - b)
  }

  // 2. Try matching meaningful prefixes/anchors of long quotes (handles ellipses or minor edits)
  if (compactQ.length > 24) {
    const head = compactQ.slice(0, Math.min(36, Math.floor(compactQ.length * 0.45)))
    const tail = compactQ.slice(-Math.min(36, Math.floor(compactQ.length * 0.45)))
    const start = haystack.indexOf(head)
    if (start >= 0) {
      const searchEnd = Math.min(haystack.length, start + Math.ceil(compactQ.length * 1.45) + 40)
      const tailPos = haystack.indexOf(tail, start)
      const end = tailPos >= 0 && tailPos <= searchEnd ? tailPos + tail.length : Math.min(haystack.length, start + compactQ.length)
      const indices = new Set()
      for (let k = start; k < end && k < owners.length; k++) indices.add(owners[k])
      return [...indices].sort((a, b) => a - b)
    }
  }

  // 3. Sliding window token match across spans
  const qTokens = tokenize(normalizeForMatch(quote))
  if (qTokens.length < 2) return []
  const qSet = new Set(qTokens)
  const spanTokens = itemsStr.map((s) => tokenize(normalizeForMatch(s)))
  const windowSize = Math.min(itemsStr.length, Math.max(4, qTokens.length * 2))
  let bestScore = 0
  let bestRange = null
  for (let start = 0; start < itemsStr.length; start++) {
    if (!spanTokens[start].some((t) => qSet.has(t))) continue
    const seen = new Set()
    for (let end = start; end < Math.min(itemsStr.length, start + windowSize); end++) {
      for (const t of spanTokens[end]) {
        if (qSet.has(t)) seen.add(t)
      }
      const score = seen.size / qSet.size
      if (score > bestScore && score >= 0.52) {
        bestScore = score
        bestRange = [start, end]
      }
      if (score >= 0.92) break
    }
  }
  if (!bestRange) return []
  const [s, e] = bestRange
  const out = []
  for (let i = s; i <= e; i++) {
    if (itemsStr[i] && itemsStr[i].trim()) out.push(i)
  }
  return out
}

export function findBestBlockForSelection(blocks, text) {
  const match = findMatchingBlocks(blocks, text)
  return match?.blocks?.[0] ?? null
}
