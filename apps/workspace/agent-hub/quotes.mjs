/**
 * Shared Quote utilities for Unified Agent Workspace & AgentHub.
 *
 * Pure JS (no Node built-in imports) so both backend (`agent-hub`, `agent-plugins`)
 * and browser frontend (`uaw-timeline.jsx`, `uaw-composer.jsx`, `uaw-side-question.jsx`)
 * share one authoritative parser and formatter.
 *
 * Supports:
 * - Structured `quotes: [{ id?, text, label?, source?, turnId? }]`
 * - Native Antigravity `transcript.jsonl` `<USER_REQUEST>` (`@[Quote]`) +
 *   `<ADDITIONAL_METADATA>` (`@[Quote] is a [Text Block]: ...`) parsing
 * - Hydrating Antigravity ACP `session/load` replay turns (where ACP drops `@[Quote]`)
 * - Universal Markdown blockquote formatting when sending quotes to any runtime
 */

const MAX_QUOTES_PER_MESSAGE = 12
const MAX_QUOTE_TEXT_LENGTH = 16_000

function cleanQuoteText(raw) {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, MAX_QUOTE_TEXT_LENGTH)
}

/**
 * Normalize an array of quote objects or raw strings into a canonical shape.
 */
export function normalizeQuoteList(raw, { deduplicate = false } = {}) {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const out = []
  const seen = new Set()
  for (let i = 0; i < raw.length && out.length < MAX_QUOTES_PER_MESSAGE; i++) {
    const entry = raw[i]
    let text = ''
    let label = ''
    let source = ''
    let turnId = ''
    let id = ''
    if (typeof entry === 'string') {
      text = cleanQuoteText(entry)
    } else if (entry && typeof entry === 'object') {
      text = cleanQuoteText(entry.text ?? entry.content ?? '')
      if (typeof entry.label === 'string' && entry.label.trim()) {
        label = entry.label.trim().slice(0, 64)
      }
      if (typeof entry.source === 'string' && entry.source.trim()) {
        source = entry.source.trim().slice(0, 32)
      }
      if (typeof entry.turnId === 'string' && entry.turnId.trim()) {
        turnId = entry.turnId.trim().slice(0, 128)
      }
      if (typeof entry.id === 'string' && entry.id.trim()) {
        id = entry.id.trim().slice(0, 128)
      }
    }
    if (!text) continue
    if (deduplicate) {
      if (seen.has(text)) continue
      seen.add(text)
    }
    const item = { text }
    if (id) item.id = id
    if (label) item.label = label
    if (source) item.source = source
    if (turnId) item.turnId = turnId
    out.push(item)
  }
  return out
}

/**
 * Format one or more quotes as clean Markdown blockquotes followed by the user's text.
 * Readable in every LLM and external UI (Antigravity Desktop, Codex CLI, ChatGPT Web, DSH).
 */
export function formatPromptWithQuotes(text = '', quotes = []) {
  const cleanText = String(text ?? '').trim()
  const normQuotes = normalizeQuoteList(quotes)
  if (normQuotes.length === 0) return cleanText

  const blocks = normQuotes.map((q) =>
    q.text
      .split('\n')
      .map((line) => (line.length > 0 ? `> ${line}` : '>'))
      .join('\n'),
  )
  const quoteSection = blocks.join('\n\n')
  return cleanText ? `${quoteSection}\n\n${cleanText}` : quoteSection
}

/**
 * Strip the exact quote prefix produced by `formatPromptWithQuotes` when hydrating
 * echoed user messages from providers that store `effectiveText` directly.
 */
export function stripFormattedQuotesPrefix(fullText = '', quotes = []) {
  const raw = String(fullText ?? '').replace(/\r\n?/g, '\n')
  const normQuotes = normalizeQuoteList(quotes)
  if (!raw || normQuotes.length === 0) return raw.trim()

  const quoteSection = normQuotes
    .map((q) =>
      q.text
        .split('\n')
        .map((line) => (line.length > 0 ? `> ${line}` : '>'))
        .join('\n'),
    )
    .join('\n\n')

  const trimmed = raw.trim()
  if (trimmed === quoteSection) return ''
  if (trimmed.startsWith(`${quoteSection}\n\n`)) {
    return trimmed.slice(quoteSection.length + 2).trim()
  }
  if (trimmed.startsWith(`${quoteSection}\n`)) {
    return trimmed.slice(quoteSection.length + 1).trim()
  }
  return trimmed
}

const MENTION_HEADER_RE = /^@\[([^\]]+)\]\s+is a \[([^\]]+)\]:[ \t]*$/gm
const METADATA_SECTION_STOP_RE =
  /\n+(?:The user has uploaded \d+ image\(s\):|The user(?:'s| is) current(?:ly)? |You can embed these images |<USER_SETTINGS_CHANGE>|<\/ADDITIONAL_METADATA>)/i

/**
 * Parse Antigravity's native `<ADDITIONAL_METADATA>` mention blocks, extracting
 * `@[Quote] is a [Text Block]: ...` (and any other `[Text Block]` mentions).
 */
export function extractAntigravityMetadataQuotes(metadataText = '') {
  const meta = String(metadataText || '').replace(/\r\n?/g, '\n')
  if (!meta || !meta.includes('is a [')) return []

  const matches = []
  MENTION_HEADER_RE.lastIndex = 0
  let m
  while ((m = MENTION_HEADER_RE.exec(meta)) !== null) {
    matches.push({
      itemName: String(m[1] || '').trim(),
      itemType: String(m[2] || '').trim(),
      headerStart: m.index,
      bodyStart: m.index + m[0].length,
    })
  }
  if (matches.length === 0) return []

  const quotes = []
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i]
    const nextStart = i + 1 < matches.length ? matches[i + 1].headerStart : meta.length
    let body = meta.slice(cur.bodyStart, nextStart)
    if (body.startsWith('\n')) body = body.slice(1)

    // Trim trailing non-mention metadata sections (e.g. uploaded images footer)
    const stopMatch = METADATA_SECTION_STOP_RE.exec(body)
    if (stopMatch) {
      body = body.slice(0, stopMatch.index)
    }

    const isTextBlock =
      /^text\s*block$/i.test(cur.itemType) ||
      /^quote(?:\s*\d+)?$/i.test(cur.itemName)
    if (!isTextBlock) continue

    const text = cleanQuoteText(body)
    if (!text) continue
    quotes.push({
      label: cur.itemName || 'Quote',
      text,
      source: 'antigravity',
    })
  }
  return normalizeQuoteList(quotes)
}

/**
 * Remove `@[Quote]` placeholders that correspond to extracted text-block quotes
 * while preserving line breaks and non-quote mentions like `@[/path/to/file]`.
 */
function stripQuoteMentionTokens(userText = '', quotes = []) {
  if (!userText || !Array.isArray(quotes) || quotes.length === 0) return String(userText || '').trim()
  let out = String(userText)
  for (const q of quotes) {
    const tokenName = String(q.label || 'Quote').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const tokenRe = new RegExp(`@\\[${tokenName}\\]`)
    out = out.replace(tokenRe, '')
  }
  // Clean up collapsed spaces left by removed inline `@[Quote]` tokens without destroying user newlines
  out = out
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return out
}

/**
 * Parse a raw Antigravity `transcript.jsonl` `USER_INPUT` content payload into
 * `{ text, quotes }`, preserving both the user's own prompt and any `@[Quote]`
 * text blocks stored in `<ADDITIONAL_METADATA>`.
 */
export function parseAntigravityUserInput(raw = '') {
  const s = String(raw || '').replace(/\r\n?/g, '\n')
  if (!s.trim()) return { text: '', quotes: [] }

  const reqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
  const metaMatch = s.match(/<ADDITIONAL_METADATA>\s*([\s\S]*?)\s*<\/ADDITIONAL_METADATA>/i)

  const quotes = metaMatch?.[1] ? extractAntigravityMetadataQuotes(metaMatch[1]) : []

  let userText = ''
  if (reqMatch && reqMatch[1] !== undefined) {
    userText = reqMatch[1].trim()
  } else {
    userText = s
      .replace(/\n?<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
      .replace(/\n?<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
      .trim()
  }

  const cleanText = quotes.length > 0 ? stripQuoteMentionTokens(userText, quotes) : userText
  return { text: cleanText, quotes }
}

/**
 * Normalize text loosely for matching ACP replayed user messages with local transcript turns.
 */
function normalizeMatchText(s = '') {
  return String(s || '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Hydrate ACP `session/load` replay turns with `quotes` recovered from local
 * Antigravity `transcript.jsonl`, because `agy acp` omits `@[Quote]` blocks
 * from `user_message_chunk` replay notifications.
 */
export function hydrateAcpTurnsWithTranscriptQuotes(acpTurns = [], transcriptTurns = []) {
  if (!Array.isArray(acpTurns) || acpTurns.length === 0) return acpTurns
  if (!Array.isArray(transcriptTurns) || transcriptTurns.length === 0) return acpTurns

  const transcriptUsers = []
  for (const t of transcriptTurns) {
    for (const it of Array.isArray(t?.items) ? t.items : []) {
      if (it?.type === 'user_message') {
        transcriptUsers.push({
          index: transcriptUsers.length,
          text: String(it.text || ''),
          normText: normalizeMatchText(it.text || ''),
          quotes: normalizeQuoteList(it.quotes),
        })
      }
    }
  }
  const withQuotes = transcriptUsers.filter((u) => u.quotes.length > 0)
  if (withQuotes.length === 0) return acpTurns

  const acpUsers = []
  for (const t of acpTurns) {
    for (const it of Array.isArray(t?.items) ? t.items : []) {
      if (it?.type === 'user_message') {
        acpUsers.push({
          index: acpUsers.length,
          item: it,
          normText: normalizeMatchText(it.text || ''),
        })
      }
    }
  }
  if (acpUsers.length === 0) return acpTurns

  const matchedAcpIndices = new Set()

  // Pass 1: exact positional + normalized text match
  for (const tu of withQuotes) {
    const au = acpUsers[tu.index]
    if (
      au &&
      !matchedAcpIndices.has(au.index) &&
      (!Array.isArray(au.item.quotes) || au.item.quotes.length === 0) &&
      au.normText === tu.normText
    ) {
      au.item.quotes = tu.quotes
      if (au.item.text && /^\s+/.test(au.item.text)) {
        au.item.text = au.item.text.trim()
      }
      matchedAcpIndices.add(au.index)
    }
  }

  // Pass 2: nearest unmatched user message with matching text
  for (const tu of withQuotes) {
    if (acpUsers[tu.index] && matchedAcpIndices.has(acpUsers[tu.index].index)) continue
    if (!tu.normText) continue
    let best = null
    let bestDist = Infinity
    for (const au of acpUsers) {
      if (matchedAcpIndices.has(au.index)) continue
      if (Array.isArray(au.item.quotes) && au.item.quotes.length > 0) continue
      if (au.normText !== tu.normText) continue
      const dist = Math.abs(au.index - tu.index)
      if (dist < bestDist) {
        best = au
        bestDist = dist
      }
    }
    if (best) {
      best.item.quotes = tu.quotes
      if (best.item.text && /^\s+/.test(best.item.text)) {
        best.item.text = best.item.text.trim()
      }
      matchedAcpIndices.add(best.index)
    }
  }

  return acpTurns
}
