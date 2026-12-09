/**
 * MIME parser, strict HTML sanitizer, inline CID data-URI resolver,
 * remote-tracking image blocker, and clean Markdown extractor for Agent Chat.
 */

import { createRequire } from 'node:module'

const _require = createRequire(import.meta.url)
let _postalMimeCtor = null
let _sanitizeHtmlFn = null
let _turndownInstance = null

async function getPostalMime() {
  if (!_postalMimeCtor) {
    const mod = await import('postal-mime')
    _postalMimeCtor = mod.default || mod
  }
  return _postalMimeCtor
}

function getSanitizeHtml() {
  if (!_sanitizeHtmlFn) {
    const loaded = _require('sanitize-html')
    _sanitizeHtmlFn = loaded.default || loaded
  }
  return _sanitizeHtmlFn
}

function getTurndown() {
  if (!_turndownInstance) {
    const TurndownService = _require('turndown')
    const Ctor = TurndownService.default || TurndownService
    _turndownInstance = new Ctor({
      headingStyle: 'atx',
      codeBlockStyle: 'fenced',
      bulletListMarker: '-',
    })
    _turndownInstance.remove(['style', 'script', 'noscript', 'head', 'title', 'iframe', 'object', 'embed'])
  }
  return _turndownInstance
}

const SAFE_INLINE_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
])
const MAX_INLINE_DATA_URI_BYTES = 1.5 * 1024 * 1024 // 1.5 MiB

export function normalizeMessageId(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  const match = /<([^>]+)>/.exec(s)
  return (match ? match[1] : s).trim().toLowerCase()
}

export function parseReferences(raw) {
  const text = Array.isArray(raw) ? raw.join(' ') : String(raw || '')
  const ids = []
  const seen = new Set()
  const re = /<([^>\s]+)>/g
  let m
  while ((m = re.exec(text))) {
    const id = m[1].trim().toLowerCase()
    if (id && !seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  if (!ids.length && text.trim()) {
    for (const token of text.trim().split(/\s+/)) {
      const id = token.replace(/^<|>$/g, '').trim().toLowerCase()
      if (id && !seen.has(id)) {
        seen.add(id)
        ids.push(id)
      }
    }
  }
  return ids
}

export function normalizeSubject(raw) {
  let s = String(raw || '').trim()
  let changed = true
  while (changed) {
    changed = false
    const next = s.replace(
      /^(?:\s*(?:re|fwd?|fw|aw|sv|回复|答复|转发)\s*(?:\[\d+\])?\s*[:：]\s*|\s*\[(?:external|外部邮件)\]\s*)/i,
      '',
    )
    if (next !== s) {
      s = next
      changed = true
    }
  }
  return s.replace(/\s+/g, ' ').trim().toLowerCase()
}

export function isReplySubject(raw) {
  return /^\s*(?:re|aw|sv|回复|答复)\s*(?:\[\d+\])?\s*[:：]/i.test(String(raw || ''))
}

function normalizeAddressEntry(entry) {
  if (!entry) return null
  if (typeof entry === 'string') {
    const trimmed = entry.trim()
    if (!trimmed) return null
    const m = /^(.*?)\s*<([^>]+)>$/.exec(trimmed)
    if (m) {
      return {
        name: m[1].replace(/^["']|["']$/g, '').trim(),
        address: m[2].trim().toLowerCase(),
      }
    }
    return { name: '', address: trimmed.toLowerCase() }
  }
  const address = String(entry.address || '').trim().toLowerCase()
  const name = String(entry.name || '').trim()
  if (!address && !name) return null
  return { name, address }
}

export function normalizeAddressList(list) {
  if (!list) return []
  const arr = Array.isArray(list) ? list : [list]
  const out = []
  for (const item of arr) {
    if (item && Array.isArray(item.group)) {
      for (const g of item.group) {
        const n = normalizeAddressEntry(g)
        if (n) out.push(n)
      }
      continue
    }
    const n = normalizeAddressEntry(item)
    if (n) out.push(n)
  }
  return out
}

export function formatAddressDisplay(entry) {
  if (!entry) return ''
  if (entry.name && entry.address) return `${entry.name} <${entry.address}>`
  return entry.name || entry.address || ''
}

function stripCssUrls(styleValue, allowRemoteImages) {
  if (!styleValue) return ''
  let s = String(styleValue)
  // Always strip expression(), behavior:, @import, javascript:
  s = s.replace(/expression\s*\([^)]*\)/gi, '')
  s = s.replace(/javascript\s*:/gi, '')
  s = s.replace(/vbscript\s*:/gi, '')
  if (!allowRemoteImages) {
    s = s.replace(/url\s*\(\s*(['"]?)\s*https?:[^)]+\)/gi, 'none')
  }
  return s
}

/**
 * Strictly sanitize HTML email body for rendering inside a sandboxed `<iframe sandbox="allow-popups ...">`.
 *
 * - Strips all script/iframe/object/form/meta/base/event-handler XSS vectors.
 * - Resolves safe `cid:` inline images to `data:` URIs (safe inside opaque-origin sandboxed iframes).
 * - Blocks remote `http(s):` images unless `allowRemoteImages: true` and returns the blocked count.
 */
export function sanitizeEmailHtml(rawHtml, { cidDataMap = new Map(), allowRemoteImages = false } = {}) {
  const input = String(rawHtml || '')
  if (!input.trim()) {
    return { html: '', blockedRemoteImages: 0 }
  }

  let blockedRemoteImages = 0

  const allowedTags = [
    'html',
    'body',
    'div',
    'span',
    'p',
    'br',
    'hr',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'blockquote',
    'pre',
    'code',
    'ul',
    'ol',
    'li',
    'dl',
    'dt',
    'dd',
    'table',
    'thead',
    'tbody',
    'tfoot',
    'tr',
    'th',
    'td',
    'caption',
    'colgroup',
    'col',
    'a',
    'img',
    'b',
    'strong',
    'i',
    'em',
    'u',
    's',
    'strike',
    'del',
    'ins',
    'sub',
    'sup',
    'small',
    'big',
    'font',
    'center',
    'mark',
    'abbr',
    'figure',
    'figcaption',
    'section',
    'article',
    'header',
    'footer',
    'main',
    'nav',
    'aside',
    'details',
    'summary',
  ]

  const cleaned = getSanitizeHtml()(input, {
    allowedTags,
    disallowedTagsMode: 'discard',
    nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'iframe', 'object', 'embed', 'form', 'svg', 'math'],
    allowedAttributes: {
      '*': [
        'style',
        'class',
        'align',
        'valign',
        'width',
        'height',
        'bgcolor',
        'color',
        'dir',
        'lang',
        'title',
      ],
      a: ['href', 'name', 'target', 'rel', 'title'],
      img: ['src', 'alt', 'width', 'height', 'title', 'style', 'data-blocked-img'],
      table: ['border', 'cellpadding', 'cellspacing', 'width', 'bgcolor', 'align', 'style'],
      td: ['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'bgcolor', 'style'],
      th: ['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'bgcolor', 'style'],
      font: ['color', 'face', 'size'],
    },
    allowedSchemes: ['http', 'https', 'mailto', 'tel', 'cid', 'data'],
    allowedSchemesByTag: {
      a: ['http', 'https', 'mailto', 'tel'],
      img: ['http', 'https', 'cid', 'data'],
    },
    allowProtocolRelative: false,
    transformTags: {
      a: (tagName, attribs) => {
        const next = { ...attribs }
        const href = String(next.href || '').trim()
        if (!/^(?:https?:|mailto:|tel:)/i.test(href)) {
          delete next.href
        } else {
          next.target = '_blank'
          next.rel = 'noopener noreferrer nofollow'
        }
        if (next.style) next.style = stripCssUrls(next.style, allowRemoteImages)
        return { tagName, attribs: next }
      },
      img: (tagName, attribs) => {
        const next = { ...attribs }
        const src = String(next.src || '').trim()
        if (/^cid:/i.test(src)) {
          const cidKey = src.slice(4).replace(/^<|>$/g, '').trim().toLowerCase()
          const resolved = cidDataMap.get(cidKey)
          if (resolved) {
            next.src = resolved
          } else {
            delete next.src
          }
        } else if (/^data:/i.test(src)) {
          // Only allow safe raster data URIs (block SVG/HTML data URIs)
          if (!/^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif);base64,/i.test(src)) {
            delete next.src
          }
        } else if (/^https?:/i.test(src)) {
          if (!allowRemoteImages) {
            blockedRemoteImages += 1
            delete next.src
            next['data-blocked-img'] = '1'
            if (!next.alt) next.alt = '[已拦截外部图片]'
          }
        } else {
          delete next.src
        }
        if (next.style) next.style = stripCssUrls(next.style, allowRemoteImages)
        return { tagName, attribs: next }
      },
      '*': (tagName, attribs) => {
        if (!attribs.style) return { tagName, attribs }
        return {
          tagName,
          attribs: {
            ...attribs,
            style: stripCssUrls(attribs.style, allowRemoteImages),
          },
        }
      },
    },
  })

  return { html: cleaned, blockedRemoteImages }
}

/**
 * Strip common quoted reply chains from plain text / Markdown to give Agent Chat a crisp primary body
 * while still allowing full-text reading when needed.
 */
export function stripQuotedReply(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n')
  const out = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    // English / Chinese standard reply separators
    if (
      /^-{2,}\s*(?:Original Message|Forwarded message|原始邮件|转发邮件)\s*-{2,}$/i.test(trimmed) ||
      /^On .+ wrote:\s*$/i.test(trimmed) ||
      /^在\s*\d{4}.+写道[:：]?\s*$/.test(trimmed) ||
      /^From:\s*.+$/i.test(trimmed) && i > 0 && lines.slice(i + 1, i + 4).some((l) => /^(?:Sent|Date|To|Subject):/i.test(l.trim())) ||
      /^发件人[:：]\s*.+$/.test(trimmed) && i > 0 && lines.slice(i + 1, i + 4).some((l) => /^(?:发送时间|日期|收件人|主题)[:：]/.test(l.trim()))
    ) {
      break
    }
    if (trimmed.startsWith('>')) continue
    out.push(line)
  }
  const result = out.join('\n').trim()
  return result || String(text || '').trim()
}

export function htmlToCleanMarkdown(rawHtml) {
  const sanitized = sanitizeEmailHtml(rawHtml, { allowRemoteImages: false }).html
  if (!sanitized.trim()) return ''
  try {
    return getTurndown()
      .turndown(sanitized)
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  } catch {
    return sanitized
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  }
}

export function makeSnippet(text, maxLen = 180) {
  const clean = stripQuotedReply(text)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#*_`>~-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (clean.length <= maxLen) return clean
  return clean.slice(0, maxLen - 1).trimEnd() + '…'
}

/**
 * Parse raw RFC 5322 `.eml` Buffer/string using `postal-mime` into a normalized structure.
 */
export async function parseRawEmail(rawSource) {
  const PostalMime = await getPostalMime()
  const parser = new PostalMime()
  const parsed = await parser.parse(rawSource)

  const fromList = normalizeAddressList(parsed.from)
  const from = fromList[0] || { name: '', address: '' }
  const to = normalizeAddressList(parsed.to)
  const cc = normalizeAddressList(parsed.cc)
  const bcc = normalizeAddressList(parsed.bcc)
  const replyTo = normalizeAddressList(parsed.replyTo)

  const messageId = normalizeMessageId(parsed.messageId)
  const inReplyTo = normalizeMessageId(parsed.inReplyTo)
  const references = parseReferences(parsed.references)
  if (inReplyTo && !references.includes(inReplyTo)) references.push(inReplyTo)

  const attachments = (parsed.attachments || []).map((att, index) => {
    const contentBuf =
      att.content instanceof Uint8Array
        ? Buffer.from(att.content.buffer, att.content.byteOffset, att.content.byteLength)
        : Buffer.from(String(att.content || ''), 'utf8')
    const mimeType = String(att.mimeType || 'application/octet-stream').toLowerCase()
    const contentId = String(att.contentId || '')
      .replace(/^<|>$/g, '')
      .trim()
      .toLowerCase()
    const isInline =
      String(att.disposition || '').toLowerCase() === 'inline' ||
      (Boolean(contentId) && SAFE_INLINE_IMAGE_TYPES.has(mimeType))
    return {
      ordinal: index,
      filename: String(att.filename || (contentId ? `${contentId}.${mimeType.split('/')[1] || 'bin'}` : `attachment-${index + 1}`)),
      mimeType,
      size: contentBuf.length,
      contentId,
      isInline,
      content: contentBuf,
    }
  })

  const cidDataMap = new Map()
  for (const att of attachments) {
    if (
      att.contentId &&
      SAFE_INLINE_IMAGE_TYPES.has(att.mimeType) &&
      att.size > 0 &&
      att.size <= MAX_INLINE_DATA_URI_BYTES
    ) {
      cidDataMap.set(att.contentId, `data:${att.mimeType};base64,${att.content.toString('base64')}`)
    }
  }

  const rawHtml = String(parsed.html || '')
  const rawText = String(parsed.text || '')

  const sanitizedBlocked = rawHtml
    ? sanitizeEmailHtml(rawHtml, { cidDataMap, allowRemoteImages: false })
    : { html: '', blockedRemoteImages: 0 }

  const cleanMarkdown = rawHtml
    ? htmlToCleanMarkdown(rawHtml)
    : rawText.replace(/\r\n/g, '\n').trim()

  const plainText = (rawText || cleanMarkdown).replace(/\r\n/g, '\n').trim()
  const snippet = makeSnippet(plainText || cleanMarkdown || parsed.subject || '')

  let sentAt = 0
  if (parsed.date) {
    const ts = Date.parse(parsed.date)
    if (Number.isFinite(ts)) sentAt = ts
  }

  return {
    messageId,
    inReplyTo,
    references,
    subject: String(parsed.subject || '(无主题)').trim() || '(无主题)',
    subjectNorm: normalizeSubject(parsed.subject || ''),
    from,
    to,
    cc,
    bcc,
    replyTo,
    sentAt,
    rawHtml,
    htmlSafe: sanitizedBlocked.html,
    blockedRemoteImages: sanitizedBlocked.blockedRemoteImages,
    plainText,
    cleanMarkdown,
    snippet,
    attachments,
    headers: parsed.headers || [],
  }
}

/**
 * Re-sanitize stored raw HTML with remote images enabled or disabled on demand,
 * injecting safe inline CID data URIs from stored attachment buffers.
 */
export function renderEmailHtmlForViewer(rawHtml, { inlineAttachments = [], allowRemoteImages = false } = {}) {
  const cidDataMap = new Map()
  for (const att of inlineAttachments) {
    if (
      att.contentId &&
      SAFE_INLINE_IMAGE_TYPES.has(String(att.mimeType || '').toLowerCase()) &&
      att.content &&
      att.content.length <= MAX_INLINE_DATA_URI_BYTES
    ) {
      cidDataMap.set(
        att.contentId.toLowerCase(),
        `data:${att.mimeType.toLowerCase()};base64,${att.content.toString('base64')}`,
      )
    }
  }
  return sanitizeEmailHtml(rawHtml, { cidDataMap, allowRemoteImages })
}
