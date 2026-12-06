import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const _require = createRequire(import.meta.url)
let _yamlMod = null
const parseYaml = (...args) => (_yamlMod ??= _require('yaml')).parse(...args)
const stringifyYaml = (...args) => (_yamlMod ??= _require('yaml')).stringify(...args)

const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/
const LEADING_H1_RE = /^(?:[ \t]*\r?\n)*#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*(?:\r?\n|$)/
export const DOC_TYPES = [
  'daily_log',
  'topic',
  'meeting',
  'reference',
  'synthesis',
  'discussion',
  'idea',
  'knowledge',
  'paper',
]
const DOC_TYPE_SET = new Set(DOC_TYPES)
const CANONICAL_LIST_FIELDS = [
  'retrieval_keywords',
  'tags',
  'topics',
  'research_problems',
  'entities',
  'retrieval_questions',
]
const MANAGED_KEYS = new Set([
  'type',
  'title',
  'retrieval_summary',
  ...CANONICAL_LIST_FIELDS,
  // Legacy journal frontmatter aliases are migrated into the canonical keys on write.
  'summary',
  'keywords',
  'questions',
  'meta_updated_at',
  'meta_source_hash',
  'meta_generator',
])
const LIMITS = {
  title: 180,
  retrieval_summary: 280,
  retrieval_keywords: { max: 15, item: 60 },
  tags: { max: 10, item: 40 },
  topics: { max: 8, item: 60 },
  research_problems: { max: 6, item: 120 },
  entities: { max: 16, item: 80 },
  retrieval_questions: { max: 6, item: 160 },
}

export function inferDocType({ group = '', title = '' } = {}) {
  if (group === '每日日志') return 'daily_log'
  if (group === '外部资料') return 'reference'
  if (group === '专题笔记') {
    if (/会议|同步会|讨论会|对齐|纪要|评审/.test(String(title || ''))) return 'meeting'
    return 'topic'
  }
  return 'topic'
}

function normalizeDocType(value, fallback = '') {
  const raw = String(value ?? '').trim().toLowerCase()
  if (DOC_TYPE_SET.has(raw)) return raw
  return DOC_TYPE_SET.has(fallback) ? fallback : ''
}
const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'are',
  'was',
  'were',
  'have',
  'has',
  'not',
  'but',
  'can',
  'will',
  'into',
  'about',
  'more',
  'than',
  'when',
  'where',
  'what',
  'which',
  'using',
  'based',
  'http',
  'https',
  'arxiv',
  'github',
  'com',
  'org',
  'pdf',
  'html',
  'md',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'docx',
  'xlsx',
  '我们',
  '可以',
  '进行',
  '需要',
  '如果',
  '以及',
  '通过',
  '但是',
  '因为',
  '所以',
  '一个',
  '这个',
  '这些',
  '目前',
  '相关',
  '主要',
  '问题',
  '方法',
  '结果',
  '内容',
  '记录',
  '整理',
  '笔记',
])

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

function normalizeHeadingForCompare(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(/\\([^\s])/g, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase()
}

export function stripDuplicateLeadingH1(body, title) {
  const text = typeof body === 'string' ? body : ''
  const match = LEADING_H1_RE.exec(text)
  if (!match) return { body: text, stripped: false, headingText: '' }
  const headingNorm = normalizeHeadingForCompare(match[1])
  const titleNorm = normalizeHeadingForCompare(title)
  const withoutDate = normalizeHeadingForCompare(String(title || '').replace(/^\d{4}-\d{2}-\d{2}[\s_-]+/, ''))
  const matches = !!headingNorm && (headingNorm === titleNorm || (!!withoutDate && headingNorm === withoutDate))
  if (!matches) return { body: text, stripped: false, headingText: '' }
  const rest = text.slice(match[0].length).replace(/^(?:[ \t]*\r?\n)+/, '')
  return { body: rest, stripped: true, headingText: match[1].trim() }
}

export function splitFrontmatter(raw) {
  const text = typeof raw === 'string' ? raw : ''
  const match = FRONTMATTER_RE.exec(text)
  if (!match) return { frontmatter: {}, frontmatterRaw: '', body: text, warning: '' }
  const yamlSource = match[1] ?? ''
  let frontmatter = {},
    warning = ''
  if (yamlSource.trim()) {
    try {
      const parsed = parseYaml(yamlSource)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) frontmatter = parsed
      else warning = '元信息 YAML 格式异常'
    } catch {
      warning = '元信息 YAML 格式异常'
    }
  }
  const rest = text.slice(match[0].length).replace(/^\r?\n/, '')
  return { frontmatter, frontmatterRaw: match[0], body: rest, warning }
}

export function composeFrontmatter(frontmatter, body, lineBreak = '\n') {
  const cleanBody = typeof body === 'string' ? body : ''
  const obj = frontmatter && typeof frontmatter === 'object' && !Array.isArray(frontmatter) ? frontmatter : {}
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined)
  if (!keys.length) return cleanBody
  const ordered = {}
  for (const k of keys) ordered[k] = obj[k]
  const dumped = stringifyYaml(ordered, { lineWidth: 0 })
    .replace(/\r?\n/g, lineBreak)
    .replace(/(?:\r?\n)+$/, '')
  const header = `---${lineBreak}${dumped}${lineBreak}---`
  if (!cleanBody) return header + lineBreak
  return `${header}${lineBreak}${lineBreak}${cleanBody}`
}

export function contentSourceHash(title, body) {
  return sha256(String(title || '').trim() + '\n' + String(body || '').trim()).slice(0, 16)
}

function cleanString(value, limit) {
  return String(value ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
}

function cleanList(values, { max, item }) {
  const raw = Array.isArray(values)
    ? values
    : typeof values === 'string'
      ? values.split(/[,，、;\n]+/)
      : []
  const seen = new Set(),
    out = []
  for (const entry of raw) {
    if (typeof entry !== 'string' && typeof entry !== 'number') continue
    const text = cleanString(entry, item)
    if (!text) continue
    const key = text.toLocaleLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(text)
    if (out.length >= max) break
  }
  return out
}

export function normalizeMetadataInput(input = {}, { title = '', group = '' } = {}) {
  const src = input && typeof input === 'object' ? input : {}
  const fallbackType = group ? inferDocType({ group, title }) : ''
  const type = normalizeDocType(src.type, fallbackType)
  const resolvedTitle = cleanString(src.title ?? title ?? '', LIMITS.title)
  const retrievalSummary = cleanString(src.retrieval_summary ?? src.summary ?? '', LIMITS.retrieval_summary)
  const retrievalKeywords = cleanList(src.retrieval_keywords ?? src.keywords, LIMITS.retrieval_keywords)
  const tags = cleanList(src.tags, LIMITS.tags)
  const topics = cleanList(src.topics, LIMITS.topics)
  const researchProblems = cleanList(src.research_problems, LIMITS.research_problems)
  const entities = cleanList(
    src.entities ?? [...(Array.isArray(src.methods) ? src.methods : []), ...(Array.isArray(src.benchmarks) ? src.benchmarks : [])],
    LIMITS.entities,
  )
  const retrievalQuestions = cleanList(src.retrieval_questions ?? src.questions, LIMITS.retrieval_questions)
  return {
    type,
    title: resolvedTitle,
    retrieval_summary: retrievalSummary,
    retrieval_keywords: retrievalKeywords,
    tags,
    topics,
    research_problems: researchProblems,
    entities,
    retrieval_questions: retrievalQuestions,
    // Backward-compatible aliases consumed by existing UI/tests.
    summary: retrievalSummary,
    keywords: retrievalKeywords,
    questions: retrievalQuestions,
  }
}

export function extractMetadata(frontmatter = {}, sourceHash = '', { title = '', group = '' } = {}) {
  const fm = frontmatter && typeof frontmatter === 'object' ? frontmatter : {}
  const fields = normalizeMetadataInput(fm, { title, group })
  const hasContent = !!(
    fields.retrieval_summary ||
    fields.retrieval_keywords.length ||
    fields.tags.length ||
    fields.topics.length ||
    fields.research_problems.length ||
    fields.entities.length ||
    fields.retrieval_questions.length
  )
  const metaSourceHash = typeof fm.meta_source_hash === 'string' ? fm.meta_source_hash.trim() : ''
  const updatedAt = typeof fm.meta_updated_at === 'string' ? fm.meta_updated_at.trim() : ''
  const generator = typeof fm.meta_generator === 'string' ? fm.meta_generator.trim() : ''
  let status = 'missing'
  if (hasContent) {
    if (metaSourceHash && sourceHash) status = metaSourceHash === sourceHash ? 'fresh' : 'stale'
    else status = 'fresh'
  }
  return {
    ...fields,
    hasContent,
    status,
    sourceHash: metaSourceHash,
    updatedAt,
    generator,
  }
}

export function mergeFrontmatter(
  existing = {},
  metadataPatch = {},
  { sourceHash = '', generator = '', updatedAt, title = '', group = '' } = {},
) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {}
  const preserved = {}
  for (const [k, v] of Object.entries(base)) {
    if (!MANAGED_KEYS.has(k)) preserved[k] = v
  }
  const normalized = normalizeMetadataInput(
    {
      ...metadataPatch,
      type: metadataPatch?.type || base.type,
      title: metadataPatch?.title || title || base.title,
    },
    { title: title || base.title || '', group },
  )
  const hasContent = !!(
    normalized.retrieval_summary ||
    CANONICAL_LIST_FIELDS.some((f) => normalized[f].length)
  )
  const next = {}
  if (hasContent || base.type || metadataPatch?.type) {
    if (normalized.type) next.type = normalized.type
    if (normalized.title) next.title = normalized.title
  }
  Object.assign(next, preserved)
  if (normalized.topics.length) next.topics = normalized.topics
  if (normalized.tags.length) next.tags = normalized.tags
  if (normalized.research_problems.length) next.research_problems = normalized.research_problems
  if (normalized.entities.length) next.entities = normalized.entities
  if (normalized.retrieval_summary) next.retrieval_summary = normalized.retrieval_summary
  if (normalized.retrieval_keywords.length) next.retrieval_keywords = normalized.retrieval_keywords
  if (normalized.retrieval_questions.length) next.retrieval_questions = normalized.retrieval_questions
  if (hasContent) {
    next.meta_updated_at = updatedAt || new Date().toISOString()
    if (sourceHash) next.meta_source_hash = sourceHash
    if (generator) next.meta_generator = generator
  }
  return next
}

function stripMarkdownPlain(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[\[[^\]]+\]\]/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\((?:<[^>]+>|[^)]+)\)/g, '$1')
    .replace(/[`*_~>#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function extractFallbackMetadata({ title = '', group = '', body = '' }) {
  const lines = String(body || '').split(/\r?\n/)
  const headings = []
  for (const line of lines) {
    const m = /^#{1,4}\s+(.+?)\s*#*$/.exec(line.trim())
    if (m) {
      const h = stripMarkdownPlain(m[1]).replace(/^\d+(?:\.\d+)*[.、)\s]+/, '').trim()
      if (h) headings.push(h)
    }
  }
  const paragraphs = String(body || '')
    .replace(/```[\s\S]*?```/g, '\n')
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter((p) => p && !/^#{1,6}\s/.test(p) && !/^\|.*\|/.test(p) && !/^!\[\[/.test(p) && !/^!\[/.test(p))
  const preferred = paragraphs.find((p) => !p.startsWith('>')) || paragraphs[0] || ''
  let summary = stripMarkdownPlain(preferred).slice(0, 170)
  if (!summary && headings.length) summary = `${title}：${headings.slice(0, 3).join('；')}`.slice(0, 170)
  if (!summary) summary = cleanString(title, 170)

  const wikiRefs = [...String(body || '').matchAll(/(?<!!)\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g)].map(
    (m) => (m[2] || m[1]).trim(),
  )
  const bolds = [...String(body || '').matchAll(/\*\*([^*\n]{2,40})\*\*/g)].map((m) => stripMarkdownPlain(m[1]))
  const codes = [...String(body || '').matchAll(/`([^`\n]{2,36})`/g)].map((m) => m[1].trim())
  const entities = []
  const entityRe = /\b(?:[A-Z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+|[A-Z]{2,}[A-Za-z0-9.-]*|[A-Z][a-z]+[A-Z][A-Za-z0-9-]*)\b/g
  const entityCounts = new Map()
  for (const m of (title + '\n' + body).matchAll(entityRe)) {
    const token = m[0]
    if (STOPWORDS.has(token.toLowerCase()) || token.length < 2) continue
    entityCounts.set(token, (entityCounts.get(token) || 0) + 1)
  }
  for (const [token] of [...entityCounts.entries()].sort((a, b) => b[1] - a[1])) entities.push(token)

  const wordCounts = new Map()
  const plainAll = stripMarkdownPlain(title + ' ' + headings.join(' ') + ' ' + body)
  for (const m of plainAll.matchAll(/[A-Za-z][A-Za-z0-9_-]{2,24}|[\p{Script=Han}]{2,6}/gu)) {
    const w = m[0].trim()
    if (STOPWORDS.has(w.toLowerCase())) continue
    wordCounts.set(w, (wordCounts.get(w) || 0) + 1)
  }
  const topWords = [...wordCounts.entries()].sort((a, b) => b[1] - a[1]).map(([w]) => w)

  const keywords = [...entities.slice(0, 6), ...codes.slice(0, 3), ...bolds.slice(0, 3), ...topWords.slice(0, 8)]
  const tags = [group, ...entities.slice(0, 3), ...topWords.slice(0, 3)].filter(Boolean)
  const topics = [...wikiRefs.slice(0, 3), ...headings.slice(0, 3), title.replace(/^\d{4}-\d{2}-\d{2}\s+/, '')].filter(
    Boolean,
  )
  const questions = []
  for (const h of headings) {
    if (questions.length >= 3) break
    if (/[？?]|为什么|如何|怎么|哪里|什么|哪些|区别|对比/.test(h)) {
      questions.push(h.endsWith('？') || h.endsWith('?') ? h : h + '？')
    } else if (h.length >= 3 && h.length <= 45) {
      questions.push(`关于「${h}」记录了哪些关键结论或细节？`)
    }
  }
  if (!questions.length && title) {
    questions.push(`「${title.replace(/^\d{4}-\d{2}-\d{2}\s+/, '')}」记录了哪些核心观点或进展？`)
  }
  const docType = inferDocType({ group, title })
  const researchProblems =
    docType === 'daily_log'
      ? []
      : headings
          .filter((h) => h.length >= 4 && h.length <= 60)
          .slice(0, 3)
  return normalizeMetadataInput(
    {
      type: docType,
      title,
      retrieval_summary: summary,
      retrieval_keywords: keywords,
      tags,
      topics,
      research_problems: researchProblems,
      entities: [...entities.slice(0, 8), ...wikiRefs.slice(0, 4)],
      retrieval_questions: questions,
    },
    { title, group },
  )
}

function buildExcerptForLLM(body, maxChars = 22000) {
  const text = String(body || '').trim()
  if (text.length <= maxChars) return text
  const headings = [...text.matchAll(/^#{1,4}\s+.+$/gm)].map((m) => m[0]).slice(0, 40)
  const head = text.slice(0, 14000)
  const tail = text.slice(-5500)
  return (
    head +
    '\n\n[... 中间内容已省略，以下是全文小节目录 ...]\n' +
    headings.join('\n') +
    '\n\n[... 以下是正文结尾部分 ...]\n' +
    tail
  )
}

const META_SYSTEM_PROMPT = `你是科研笔记与学习日志的统一元信息整理助手。请阅读给定的 Markdown 文档，严格依据文档中真实出现的内容，输出与全库论文笔记一致的 Layer 0 检索元信息 JSON。

核心原则：
1. 严格只输出一个 JSON 对象，不要输出额外解释、前后缀或 Markdown 代码块。
2. 禁止编造文档中没有出现的实验数据、结论或专有名词；区分实测事实与待验证判断。
3. 兼顾文档特有术语与跨文档通用技术概念，避免 AI、Robot、Machine Learning 等缺乏辨识度的宽泛词。
4. 字段格式如下（键名固定 snake_case，空维度返回 []）：
{
  "type": "daily_log | topic | meeting | reference | synthesis | discussion | idea | knowledge | paper",
  "retrieval_summary": "100-150字简体中文独立检索摘要，概括核心问题、关键判断/结论、进展与适用边界（简短日志如实精简）",
  "retrieval_keywords": ["5-12个高辨识度技术关键词，适当保留中英文别名"],
  "tags": ["3-6个少量稳定的分类标签，便于筛选"],
  "topics": ["1-4个所属长期研究方向、专题或项目名称"],
  "research_problems": ["0-4个该文档围绕的具体研究或工程问题，使用跨笔记可比表述；简短每日日志可返回 []"],
  "entities": ["0-12个文中明确提到的论文名、模型、框架、Benchmark、工具或系统名"],
  "retrieval_questions": ["2-5个未来可能实际搜索的自然语言问题（专题/综述/会议至少包含1个机制归因或方案比较问题）"]
}
5. 按分类合理选择 type：每日日志默认 daily_log，外部资料默认 reference，会议/对齐纪要选 meeting，跨论文综合分析选 synthesis，其余专题调研/设计笔记选 topic。`

export function parseMetadataJsonResponse(rawText, context = {}) {
  const cleaned = String(rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim()
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = (fenced ? fenced[1] : cleaned).trim()
  let parsed = null
  try {
    parsed = JSON.parse(candidate)
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) parsed = JSON.parse(candidate.slice(start, end + 1))
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw Error('模型返回的元信息不是有效 JSON 对象')
  const normalized = normalizeMetadataInput(parsed, context)
  if (!normalized.retrieval_summary && !normalized.retrieval_keywords.length && !normalized.tags.length)
    throw Error('模型返回的元信息为空')
  return normalized
}

async function resolveDshRoute(ctx, chat) {
  const llm = ctx?.get?.('llm') ?? ctx?.llm
  if (!llm || typeof llm.stream !== 'function') return null
  const agentModel = chat ? ctx?.agents?.get?.(chat)?.model?.current?.() : null
  if (agentModel?.provider && agentModel?.model) {
    return { llm, provider: agentModel.provider, model: agentModel.model }
  }
  const defaultSel = (ctx?.get?.('agentDefaultModel') ?? ctx?.agentDefaultModel)?.currentSelection?.()
  if (defaultSel?.provider && defaultSel?.model) {
    return { llm, provider: defaultSel.provider, model: defaultSel.model }
  }
  const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
  for (const p of providers) {
    const pid = typeof p === 'string' ? p : p?.id
    if (!pid) continue
    if (typeof llm.listModels === 'function') {
      const models = await llm.listModels(pid).catch(() => [])
      const first = models.find((m) => m?.id)
      if (first) return { llm, provider: pid, model: first.id }
    }
  }
  return null
}

function createAbortError(message = '已停止生成检索元信息') {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(createAbortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(createAbortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

async function callDshLlm(route, userPrompt, signal, systemPrompt = META_SYSTEM_PROMPT) {
  if (signal?.aborted) throw createAbortError()
  const textByIndex = new Map()
  const finishedBlocks = []
  let finished = false
  const stream = route.llm.stream({
    provider: route.provider,
    model: route.model,
    system: systemPrompt,
    messages: [{ role: 'user', content: [{ type: 'text', text: userPrompt }] }],
    maxTokens: 1200,
    signal,
  })
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw createAbortError()
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        const idx = chunk.index ?? 0
        textByIndex.set(idx, (textByIndex.get(idx) || '') + chunk.text)
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
        finishedBlocks.push(chunk.block.text)
      } else if (chunk.type === 'finish') {
        finished = true
        if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') {
          if (signal?.aborted) throw createAbortError()
          const msg = chunk.reason.failure?.message || chunk.reason.failure?.code || chunk.reason.kind
          throw Error('DSH 模型调用失败：' + msg)
        }
      }
    }
  } finally {
    if (signal?.aborted && typeof stream?.return === 'function') {
      void Promise.resolve(stream.return()).catch(() => {})
    }
  }
  if (signal?.aborted) throw createAbortError()
  if (!finished && !textByIndex.size && !finishedBlocks.length) throw Error('DSH 模型未返回完整结果')
  const raw = finishedBlocks.length
    ? finishedBlocks.join('\n')
    : [...textByIndex.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, t]) => t)
        .join('')
  return { raw, generator: `${route.provider}/${route.model}` }
}

async function readRootEnv(root) {
  if (!root) return {}
  let text = ''
  try {
    text = await readFile(join(root, '.env'), 'utf8')
  } catch {
    return {}
  }
  const out = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const clean = line.startsWith('export ') ? line.slice(7).trim() : line
    const eq = clean.indexOf('=')
    if (eq <= 0) continue
    const key = clean.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let val = clean.slice(eq + 1).trim()
    if (val.length >= 2 && val[0] === val.at(-1) && (val[0] === '"' || val[0] === "'")) val = val.slice(1, -1)
    else if (val.includes(' #')) val = val.split(' #', 1)[0].trim()
    out[key] = val
  }
  return out
}

async function callEnvOpenAi(root, userPrompt, signal, systemPrompt = META_SYSTEM_PROMPT) {
  const fileEnv = await readRootEnv(root)
  const pick = (name) => process.env[name] || fileEnv[name] || ''
  const apiKey = pick('LIBRARY_LLM_API_KEY') || pick('OPENAI_API_KEY')
  const model = pick('LIBRARY_LLM_MODEL')
  if (!apiKey || !model) return null
  const baseUrl = (pick('LIBRARY_LLM_BASE_URL') || 'https://api.openai.com/v1').replace(/\/+$/, '')
  const url = baseUrl.endsWith('/chat/completions') ? baseUrl : baseUrl + '/chat/completions'
  const payload = {
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    response_format: { type: 'json_object' },
    max_tokens: 1200,
  }
  const send = async (bodyObj) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + apiKey,
      },
      body: JSON.stringify(bodyObj),
      signal,
    })
  let res = await send(payload)
  if (!res.ok && res.status === 400) {
    const retryPayload = { ...payload }
    delete retryPayload.response_format
    res = await send(retryPayload)
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200)
    throw Error(`LLM HTTP ${res.status}${detail ? ': ' + detail : ''}`)
  }
  const data = await res.json()
  const content = data?.choices?.[0]?.message?.content
  if (typeof content !== 'string' || !content.trim()) throw Error('LLM 未返回文本内容')
  return { raw: content, generator: model }
}

export async function generateMetadataForDoc({
  ctx,
  root,
  chat,
  doc,
  signal,
  allowFallback = true,
  prompts,
  promptId = 'journal.metadata',
}) {
  const body = String(doc?.body || '').trim()
  if (!body) throw Error('笔记正文为空，暂无法生成元信息')
  const systemPrompt = prompts ? await prompts.getText(promptId).catch(() => META_SYSTEM_PROMPT) : META_SYSTEM_PROMPT
  const userPrompt = [
    `分类：${doc.group || ''}`,
    `标题：${doc.title || ''}`,
    `路径：${doc.id || ''}`,
    '',
    '正文内容：',
    buildExcerptForLLM(body),
  ].join('\n')
  const errors = []
  const timeoutSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(45000)])
    : AbortSignal.timeout(45000)

  try {
    const route = await resolveDshRoute(ctx, chat)
    if (route) {
      const { raw, generator } = await callDshLlm(route, userPrompt, timeoutSignal, systemPrompt)
      return {
        metadata: parseMetadataJsonResponse(raw, { title: doc.title, group: doc.group }),
        generator,
        fallback: false,
        warning: '',
      }
    }
  } catch (e) {
    if (signal?.aborted) throw e
    errors.push(e.message)
  }

  try {
    const envResult = await callEnvOpenAi(root, userPrompt, timeoutSignal, systemPrompt)
    if (envResult) {
      return {
        metadata: parseMetadataJsonResponse(envResult.raw, { title: doc.title, group: doc.group }),
        generator: envResult.generator,
        fallback: false,
        warning: '',
      }
    }
  } catch (e) {
    if (signal?.aborted) throw e
    errors.push(e.message)
  }

  const reason = errors.length ? errors.join('；') : '当前未配置可用模型'
  if (!allowFallback) throw Error(reason)
  return {
    metadata: extractFallbackMetadata(doc),
    generator: 'local-fallback',
    fallback: true,
    warning: reason,
  }
}

export class JournalMetadataManager {
  constructor(journal, ctx, { root, autoDelayMs = 4000, minAutoChars = 15, generator, prompts, promptId = 'journal.metadata' } = {}) {
    this.journal = journal
    this.ctx = ctx
    this.root = root || journal.root
    this.autoDelayMs = autoDelayMs
    this.minAutoChars = minAutoChars
    this.generatorFn = generator || generateMetadataForDoc
    this.prompts = prompts || null
    this.promptId = promptId
    this.timers = new Map()
    this.jobs = new Map()
    this.inFlight = new Map()
    this.batch = {
      running: false,
      mode: '',
      total: 0,
      completed: 0,
      succeeded: 0,
      fallbackCount: 0,
      failed: 0,
      currentId: '',
      errors: [],
    }
    this.batchAbort = null
  }
  job(id) {
    return this.jobs.get(id) || null
  }
  batchStatus() {
    return { ...this.batch, errors: [...this.batch.errors] }
  }
  clearTimer(id) {
    const timer = this.timers.get(id)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(id)
      return true
    }
    return false
  }
  cancelDoc(id, { markCanceled = false } = {}) {
    const hadTimer = this.clearTimer(id)
    const active = this.inFlight.get(id)
    if (active) {
      this.inFlight.delete(id)
      active.canceled = true
      active.controller.abort(createAbortError())
      if (markCanceled) {
        this.jobs.set(id, {
          status: 'canceled',
          mode: active.mode,
          error: '',
          warning: '',
          fallback: false,
          updatedAt: new Date().toISOString(),
        })
      } else {
        this.jobs.delete(id)
      }
      return true
    }
    const existing = this.jobs.get(id)
    if (existing?.status === 'queued') {
      if (markCanceled) {
        this.jobs.set(id, {
          status: 'canceled',
          mode: existing.mode || 'auto',
          error: '',
          warning: '',
          fallback: false,
          updatedAt: new Date().toISOString(),
        })
      } else {
        this.jobs.delete(id)
      }
      return true
    }
    return hadTimer
  }
  renamed(oldId, newId) {
    this.cancelDoc(oldId)
    const oldJob = this.jobs.get(oldId)
    if (oldJob) {
      this.jobs.delete(oldId)
      this.jobs.set(newId, oldJob)
    }
  }
  removed(id) {
    this.cancelDoc(id)
    this.jobs.delete(id)
  }
  scheduleAuto(id, chat, expectedBodyRevision = '') {
    this.cancelDoc(id)
    this.jobs.set(id, {
      status: 'queued',
      mode: 'auto',
      error: '',
      warning: '',
      fallback: false,
      updatedAt: new Date().toISOString(),
    })
    const timer = setTimeout(() => {
      this.timers.delete(id)
      void this.runAuto(id, chat, expectedBodyRevision)
    }, this.autoDelayMs)
    timer.unref?.()
    this.timers.set(id, timer)
    return true
  }
  async runAuto(id, chat, expectedBodyRevision = '') {
    try {
      const catalog = await this.journal.catalog()
      const entry = catalog.entries.get(id)
      if (!entry || entry.body.trim().length < this.minAutoChars) {
        this.jobs.delete(id)
        return
      }
      if (expectedBodyRevision && entry.bodyRevision !== expectedBodyRevision) {
        this.jobs.delete(id)
        return
      }
      if (entry.metadata.status === 'fresh') {
        this.jobs.set(id, {
          status: 'ready',
          mode: 'auto',
          error: '',
          warning: '',
          fallback: entry.metadata.generator === 'local-fallback',
          updatedAt: new Date().toISOString(),
        })
        return
      }
      await this.generateOne(id, { chat, mode: 'auto', force: false, allowFallback: false })
    } catch (e) {
      this.jobs.set(id, {
        status: 'error',
        mode: 'auto',
        error: e.message,
        warning: '',
        fallback: false,
        updatedAt: new Date().toISOString(),
      })
    }
  }
  async generateOne(id, { chat = '', mode = 'manual', force = true, allowFallback = true, signal } = {}) {
    this.clearTimer(id)
    const active = this.inFlight.get(id)
    if (active) return active.task
    const controller = new AbortController()
    const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    const entry = { task: null, controller, mode, canceled: false }
    const task = (async () => {
      if (combinedSignal.aborted || entry.canceled) return { id, canceled: true }
      const catalog = await this.journal.catalog()
      if (combinedSignal.aborted || entry.canceled) return { id, canceled: true }
      const docEntry = catalog.entries.get(id)
      if (!docEntry) throw Error('找不到这篇笔记，请先保存正文')
      if (!docEntry.body.trim()) throw Error('笔记正文为空，暂无法生成元信息')
      if (!force && docEntry.metadata.status === 'fresh') {
        return {
          id,
          revision: docEntry.revision,
          bodyRevision: docEntry.bodyRevision,
          metadata: docEntry.metadata,
          fallback: docEntry.metadata.generator === 'local-fallback',
          warning: '',
          skipped: true,
        }
      }
      const analyzedHash = docEntry.sourceHash
      this.jobs.set(id, {
        status: 'running',
        mode,
        error: '',
        warning: '',
        fallback: false,
        updatedAt: new Date().toISOString(),
      })
      const canDowngrade =
        allowFallback && (!docEntry.metadata.hasContent || docEntry.metadata.generator === 'local-fallback')
      const generated = await raceWithSignal(
        this.generatorFn({
          ctx: this.ctx,
          root: this.root,
          chat,
          doc: { id: docEntry.id, title: docEntry.title, group: docEntry.group, body: docEntry.body },
          signal: combinedSignal,
          allowFallback: canDowngrade,
          prompts: this.prompts,
          promptId: this.promptId,
        }),
        combinedSignal,
      )
      if (combinedSignal.aborted || entry.canceled || this.inFlight.get(id) !== entry) {
        return { id, canceled: true }
      }
      const saved = await this.journal.saveMetadata(id, generated.metadata, {
        sourceHash: analyzedHash,
        generator: generated.generator,
      })
      if (this.inFlight.get(id) === entry) {
        this.jobs.set(id, {
          status: 'ready',
          mode,
          error: '',
          warning: generated.warning || '',
          fallback: !!generated.fallback,
          updatedAt: new Date().toISOString(),
        })
        // If the user kept editing while generation ran, schedule one follow-up refresh.
        if (saved.metadata.status === 'stale' && mode === 'auto') {
          this.scheduleAuto(id, chat, saved.bodyRevision)
        }
      }
      return {
        ...saved,
        fallback: !!generated.fallback,
        warning: generated.warning || '',
        skipped: false,
      }
    })()
      .catch((e) => {
        if (combinedSignal.aborted || entry.canceled || e?.name === 'AbortError') {
          if (this.inFlight.get(id) === entry) {
            this.jobs.set(id, {
              status: 'canceled',
              mode,
              error: '',
              warning: '',
              fallback: false,
              updatedAt: new Date().toISOString(),
            })
          }
          return { id, canceled: true }
        }
        if (this.inFlight.get(id) === entry) {
          this.jobs.set(id, {
            status: 'error',
            mode,
            error: e.message,
            warning: '',
            fallback: false,
            updatedAt: new Date().toISOString(),
          })
        }
        throw e
      })
      .finally(() => {
        if (this.inFlight.get(id) === entry) this.inFlight.delete(id)
      })
    entry.task = task
    this.inFlight.set(id, entry)
    return task
  }
  async startBatch({ chat = '', mode = 'missing-or-stale' } = {}) {
    if (mode === 'cancel') {
      const currentId = this.batch.currentId
      const abort = this.batchAbort
      this.batchAbort = null
      this.batch.running = false
      this.batch.currentId = ''
      abort?.abort(createAbortError('已停止批量元信息生成'))
      if (currentId) this.cancelDoc(currentId, { markCanceled: true })
      return this.batchStatus()
    }
    if (!['missing', 'missing-or-stale', 'all'].includes(mode)) throw Error('未知批量生成模式')
    if (this.batch.running) return this.batchStatus()
    const catalog = await this.journal.catalog()
    const targets = [...catalog.entries.values()]
      .filter((entry) => {
        if (!entry.body.trim()) return false
        if (mode === 'all') return true
        if (mode === 'missing') return entry.metadata.status === 'missing'
        return entry.metadata.status !== 'fresh'
      })
      .sort((a, b) => b.title.localeCompare(a.title, 'zh-CN', { numeric: true }))
    this.batch = {
      running: targets.length > 0,
      mode,
      total: targets.length,
      completed: 0,
      succeeded: 0,
      fallbackCount: 0,
      failed: 0,
      currentId: targets[0]?.id || '',
      errors: [],
    }
    if (!targets.length) return this.batchStatus()
    const controller = new AbortController()
    this.batchAbort = controller
    void (async () => {
      try {
        for (const entry of targets) {
          if (controller.signal.aborted || this.batchAbort !== controller) break
          this.batch.currentId = entry.id
          try {
            const res = await this.generateOne(entry.id, {
              chat,
              mode: 'batch',
              force: mode === 'all',
              allowFallback: true,
              signal: controller.signal,
            })
            if (controller.signal.aborted || this.batchAbort !== controller) break
            if (res?.canceled) continue
            this.batch.succeeded++
            if (res.fallback) this.batch.fallbackCount++
          } catch (e) {
            if (controller.signal.aborted || this.batchAbort !== controller) break
            this.batch.failed++
            if (this.batch.errors.length < 10)
              this.batch.errors.push({ id: entry.id, title: entry.title, error: e.message })
          } finally {
            if (!controller.signal.aborted && this.batchAbort === controller) this.batch.completed++
          }
        }
      } finally {
        if (this.batchAbort === controller) {
          this.batch.running = false
          this.batch.currentId = ''
          this.batchAbort = null
        }
      }
    })()
    return this.batchStatus()
  }
  dispose() {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const active of this.inFlight.values()) {
      active.canceled = true
      active.controller.abort(createAbortError('服务已关闭'))
    }
    this.inFlight.clear()
    this.batchAbort?.abort()
    this.batchAbort = null
    this.batch.running = false
    this.batch.currentId = ''
  }
}
