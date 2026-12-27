/**
 * Browser-safe pure helpers for extracting and matching academic paper links
 * (arXiv / alphaXiv / DOI / direct PDF URLs) inside clips and notes.
 */

const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"'`)\]]+/gi
const ARXIV_ID_RE = /^\/(?:abs|pdf|html)\/(.+?)(?:v\d+)?(?:\.pdf)?\/?$/i

export function normalizePaperIdentity(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  if (/^arxiv:/i.test(raw)) {
    return raw
      .normalize('NFKC')
      .toLocaleLowerCase()
      .replace(/\s+/g, '')
      .replace(/v\d+$/, '')
  }
  if (/^doi:/i.test(raw)) {
    return raw.normalize('NFKC').toLocaleLowerCase().trim()
  }
  try {
    const url = new URL(raw)
    if (!['https:', 'http:'].includes(url.protocol)) return ''
    const host = url.hostname.replace(/^www\./, '').toLowerCase()
    if (host === 'arxiv.org' || host === 'alphaxiv.org') {
      const m = ARXIV_ID_RE.exec(url.pathname)
      if (m?.[1]) return 'arxiv:' + m[1].toLowerCase()
    }
    if (host === 'doi.org' || host === 'dx.doi.org') {
      const doi = decodeURIComponent(url.pathname.slice(1)).replace(/\/+$/, '').toLowerCase()
      if (doi) return 'doi:' + doi
    }
    url.hash = ''
    return url.href.replace(/\/$/, '')
  } catch {
    return ''
  }
}

export function classifyAcademicUrl(rawUrl) {
  const cleaned = String(rawUrl || '').trim().replace(/[.,;:!?)\]}>。，；：！？）】》」』]+$/, '')
  if (!/^https?:\/\//i.test(cleaned)) return null
  try {
    const url = new URL(cleaned)
    const host = url.hostname.replace(/^www\./, '').toLowerCase()
    if (host === 'arxiv.org' || host === 'alphaxiv.org') {
      const m = ARXIV_ID_RE.exec(url.pathname)
      if (m?.[1]) {
        const arxivId = m[1].toLowerCase()
        return {
          url: cleaned,
          identity: 'arxiv:' + arxivId,
          kind: 'arxiv',
          label: `arXiv:${arxivId}`,
          downloadUrl: `https://arxiv.org/pdf/${arxivId}.pdf`,
        }
      }
    }
    if (host === 'doi.org' || host === 'dx.doi.org') {
      const doi = decodeURIComponent(url.pathname.slice(1)).replace(/\/+$/, '')
      if (doi) {
        return {
          url: cleaned,
          identity: 'doi:' + doi.toLowerCase(),
          kind: 'doi',
          label: `DOI:${doi.slice(0, 32)}`,
          downloadUrl: '',
        }
      }
    }
    if (/\.pdf(?:$|[?#])/i.test(url.pathname + url.search)) {
      const parts = url.pathname.split('/').filter(Boolean)
      const tail = decodeURIComponent(parts.at(-1) || 'paper.pdf').replace(/\.pdf$/i, '')
      return {
        url: cleaned,
        identity: normalizePaperIdentity(cleaned),
        kind: 'pdf',
        label: tail.slice(0, 36) || 'PDF',
        downloadUrl: cleaned,
      }
    }
    return null
  } catch {
    return null
  }
}

export function extractPaperLinksFromClip(item, maxLinks = 3) {
  const found = []
  const seen = new Set()
  const pushUrl = (raw) => {
    const info = classifyAcademicUrl(raw)
    if (!info || seen.has(info.identity)) return
    seen.add(info.identity)
    found.push(info)
  }
  if (item?.source?.url) pushUrl(item.source.url)
  const text = String(item?.markdown || '')
  let match
  URL_IN_TEXT_RE.lastIndex = 0
  while ((match = URL_IN_TEXT_RE.exec(text)) !== null && found.length < maxLinks) {
    pushUrl(match[0])
  }
  return found.slice(0, maxLinks)
}

export function buildCardIdentityMap(cards = []) {
  const map = new Map()
  for (const card of cards || []) {
    if (!card?.id) continue
    const candidates = [card.paperId, card.url, card.src?.url, card.metadata?.arxiv, card.metadata?.doi]
    for (const val of candidates) {
      const norm = normalizePaperIdentity(val)
      if (norm && !map.has(norm)) map.set(norm, card)
    }
  }
  return map
}

export function matchPaperCard(linkInfo, cardsOrMap) {
  if (!linkInfo?.identity) return null
  const map = cardsOrMap instanceof Map ? cardsOrMap : buildCardIdentityMap(cardsOrMap)
  return map.get(linkInfo.identity) || null
}

export function suggestTitleForAcademicLink(linkInfo, sourceTitle = '') {
  const rawTitle = String(sourceTitle || '')
    .replace(/\s*[-|·]\s*(?:arXiv|alphaXiv|PDF|Google Scholar).*$/i, '')
    .replace(/\r?\n/g, ' ')
    .trim()
  if (rawTitle && rawTitle.length >= 4 && !/^https?:\/\//i.test(rawTitle)) {
    return rawTitle.slice(0, 140)
  }
  return linkInfo?.label || '未命名论文'
}
