export const stages = ['全部论文', '待读', '阅读中', '待审阅', '已归档']
export const materials = {
  note: '笔记',
  source: '原文',
  insight: '洞察',
  discussion: '讨论',
  incomplete: '笔记字段待补充',
}
const fields = new Set(['tag', 'year', 'status', 'has', 'method', 'author', 'venue'])
const normalize = (s) =>
  String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()

// Quotes keep a multiword value together, including in field:"a b".
export function parseQuery(input) {
  const parts = input.trim().match(/(?:[^\s"]+|"(?:\\.|[^"\\])*"?)+/gu) || []
  const filters = [],
    words = []
  let error = ''
  for (const raw of parts) {
    const token = raw.replace(/"((?:\\.|[^"\\])*)"/g, (_, value) => value.replace(/\\(["\\])/g, '$1'))
    const match = /^(-?)([a-z]+)(:|>=|<=|>|<|=)(.*)$/i.exec(token)
    if (!match || !fields.has(match[2].toLowerCase())) {
      words.push(token)
      continue
    }
    const [, minus, name, op, value] = match,
      key = name.toLowerCase()
    if (
      !value ||
      (key !== 'year' && op !== ':') ||
      (key === 'year' && !/^\d{4}$/.test(value)) ||
      (key === 'has' && !Object.hasOwn(materials, value)) ||
      (key === 'status' && !stages.slice(1).includes(value))
    )
      error ||= '请检查筛选条件 ' + raw
    filters.push({ key, op, value, exclude: !!minus, raw })
  }
  return { filters, words, error }
}
export function quoteFilter(key, value) {
  return key + ':' + JSON.stringify(String(value))
}
function matchesField(card, { key, op, value }) {
  if (key === 'year') {
    const year = Number(card.metadata.year),
      n = Number(value)
    if (!year) return false
    if (op === '>=') return year >= n
    if (op === '<=') return year <= n
    if (op === '>') return year > n
    if (op === '<') return year < n
    return year === n
  }
  if (key === 'status') return card.status === value
  if (key === 'has')
    return {
      incomplete: card.noteCount > 0 && !!card.formatMissing?.length,
      note: card.noteCount > 0,
      source: card.sourceAvailable,
      discussion: card.discussion,
      insight: !!(
        card.insightCount ||
        card.highlights?.insight ||
        card.highlights?.takeaway ||
        card.highlights?.inference
      ),
    }[value]
  const values =
    key === 'tag'
      ? card.tags
      : key === 'author'
        ? card.metadata.authors
        : key === 'method'
          ? [card.metadata.methods, card.metadata.method_families].flat()
          : card.metadata.venue
  return [values]
    .flat()
    .some((v) =>
      key === 'tag' ? normalize(v) === normalize(value) : normalize(v).includes(normalize(value)),
    )
}
export function filterCards(cards, stage, parsed, literal = true) {
  if (parsed.error) return []
  return cards.filter((card) => {
    if (stage !== stages[0] && card.status !== stage) return false
    if (!parsed.filters.every((f) => f.exclude !== !!matchesField(card, f))) return false
    if (!literal || !parsed.words.length) return true
    const text = normalize(
      [
        card.title,
        card.paperId,
        card.summary,
        card.queryHints,
        ...card.tags,
        ...Object.values(card.metadata),
        ...Object.values(card.highlights || {}),
        ...(card.observations || []).map((i) => i.text),
      ].join(' '),
    )
    return parsed.words.every((w) => text.includes(normalize(w)))
  })
}
