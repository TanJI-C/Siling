import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { readdir, readFile, realpath, stat, open, rename, link, unlink, mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, extname, join, resolve, relative, sep } from 'node:path'
import { journalWiki } from '../shared/journal-links.mjs'
import { identity } from '../library/paper-catalog.mjs'
import {
  composeFrontmatter,
  contentSourceHash,
  extractMetadata,
  mergeFrontmatter,
  splitFrontmatter,
  stripDuplicateLeadingH1,
} from './journal-metadata.mjs'

const _require = createRequire(import.meta.url)
let _parser = null
let _lockfile = null
function getParser() {
  if (!_parser) {
    const mod = _require('markdown-it')
    const MarkdownIt = mod.default || mod
    _parser = new MarkdownIt({ html: false }).use(journalWiki)
  }
  return _parser
}
function getLockfile() {
  if (!_lockfile) {
    const mod = _require('proper-lockfile')
    _lockfile = mod.default || mod
  }
  return _lockfile
}
const folders = ['每日日志', '专题笔记', '外部资料']
const mime = new Map(
  Object.entries({
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.pdf': 'application/pdf',
    '.md': 'text/plain; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.m4a': 'audio/mp4',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
  }),
)
const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
const digest = (text) => createHash('sha256').update(text).digest('hex')
const lockDirectory = (dir) => getLockfile().lock(dir, { retries: { retries: 8, minTimeout: 35, maxTimeout: 180 } })
const toPosix = (p) => p.split(sep).join('/')

function parseDocument(text) {
  const refs = new Set(),
    headings = []
  const blocks = getParser().parse(text, { journal: true })
  for (const [i, block] of blocks.entries()) {
    if (block.type === 'heading_open') {
      const title = (blocks[i + 1]?.children || []).map((token) => token.content).join('')
      headings.push({ line: block.map[0], title })
    }
    for (const token of block.children || []) {
      if (token.type === 'journal_wiki') refs.add(token.meta.target)
      if (token.type === 'link_open') refs.add(token.attrGet('href'))
      if (token.type === 'image') refs.add(token.attrGet('src'))
    }
  }
  return { refs: [...refs].filter(Boolean), headings }
}

function validateTitle(rawTitle) {
  if (typeof rawTitle !== 'string') throw Error('标题不能为空')
  const cleaned = rawTitle
    .replace(/\r?\n/g, ' ')
    .trim()
    .replace(/\.md$/i, '')
    .trim()
  if (!cleaned) throw Error('标题不能为空')
  if (cleaned.length > 160) throw Error('标题过长（最多 160 字）')
  if (/[/\\:*?"<>|\x00-\x1f\x7f]/.test(cleaned)) throw Error('标题不能包含 / \\ : * ? " < > | 等路径字符')
  if (cleaned === '.' || cleaned === '..' || cleaned.startsWith('.')) throw Error('标题不能以点号开头')
  return cleaned
}

function rewriteSegmentLinks(segment, fromId, oldId, newId, catalog, resolveRef) {
  const oldTitle = basename(oldId, '.md')
  const newTitle = basename(newId, '.md')
  const hasBasenameCollision = [...catalog.entries.keys(), ...catalog.assets].some(
    (key) => key !== oldId && (basename(key) === newTitle || basename(key, '.md') === newTitle || basename(key) === newTitle + '.md'),
  )
  let count = 0
  // Match inline code spans first so code examples are skipped untouched.
  const tokenRe =
    /(`+)[\s\S]*?\1|(!?)\[\[([^\]\n|]+)(?:\|([^\]\n]*))?\]\]|(!?)\[([^\]\n]*)\]\((\s*)(?:<([^>\n]+)>|([^\s)\n]+))(\s+(?:"[^"]*"|'[^']*'))?(\s*)\)/g
  const rewritten = segment.replace(
    tokenRe,
    (full, codeTick, wikiBang, wikiTarget, wikiAlias, mdBang, mdLabel, mdLead, mdAngle, mdBare, mdTitle, mdTrail) => {
      if (codeTick) return full
      if (wikiTarget !== undefined) {
        if (wikiBang === '!') return full
        const resolved = resolveRef(fromId, wikiTarget, catalog)
        if (resolved?.kind !== 'doc' || resolved.id !== oldId) return full
        const hashIdx = wikiTarget.indexOf('#')
        const rawPath = hashIdx < 0 ? wikiTarget : wikiTarget.slice(0, hashIdx)
        const anchorPart = hashIdx < 0 ? '' : wikiTarget.slice(hashIdx)
        const hasMd = /\.md$/i.test(rawPath)
        let nextPath
        if (rawPath.includes('/')) {
          if (rawPath.startsWith('./') || rawPath.startsWith('../')) {
            let rel = toPosix(relative(dirname(fromId), newId))
            if (rawPath.startsWith('./') && !rel.startsWith('.')) rel = './' + rel
            nextPath = hasMd ? rel : rel.replace(/\.md$/i, '')
          } else {
            nextPath = hasMd ? newId : newId.replace(/\.md$/i, '')
          }
        } else if (hasBasenameCollision) {
          nextPath = hasMd ? newId : newId.replace(/\.md$/i, '')
        } else {
          nextPath = hasMd ? newTitle + '.md' : newTitle
        }
        const nextAlias =
          wikiAlias === undefined ? '' : '|' + (wikiAlias === oldTitle ? newTitle : wikiAlias)
        count++
        return `[[${nextPath}${anchorPart}${nextAlias}]]`
      }
      if (mdLabel !== undefined) {
        if (mdBang === '!') return full
        const rawHref = mdAngle !== undefined ? mdAngle : mdBare
        if (!rawHref) return full
        const resolved = resolveRef(fromId, rawHref, catalog)
        if (resolved?.kind !== 'doc' || resolved.id !== oldId) return full
        const hashIdx = rawHref.indexOf('#')
        const anchorPart = hashIdx < 0 ? '' : rawHref.slice(hashIdx)
        const rel = toPosix(relative(dirname(fromId), newId))
        count++
        const nextHref = mdAngle !== undefined ? `<${rel}${anchorPart}>` : encodeURI(rel) + anchorPart
        return `[${mdLabel}](${mdLead || ''}${nextHref}${mdTitle || ''}${mdTrail || ''})`
      }
      return full
    },
  )
  return { text: rewritten, count }
}

export function rewriteJournalLinks(text, fromId, oldId, newId, catalog, resolveRef) {
  const lines = text.split(/(\r?\n)/)
  let inFence = '',
    out = '',
    count = 0
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i]
    const nl = lines[i + 1] || ''
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence) {
      if (!inFence) inFence = fence[1][0]
      else if (fence[1][0] === inFence && /^\s*(`{3,}|~{3,})\s*$/.test(line)) inFence = ''
      out += line + nl
      continue
    }
    if (inFence) {
      out += line + nl
      continue
    }
    const res = rewriteSegmentLinks(line, fromId, oldId, newId, catalog, resolveRef)
    out += res.text + nl
    count += res.count
  }
  return { text: out, count }
}

async function scan(base, sub, accept, result) {
  const dir = join(base, sub)
  if ((await realpath(dir).catch(() => '')) !== dir) return
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const id = toPosix(join(sub, entry.name))
    if (entry.isDirectory()) await scan(base, id, accept, result)
    else if (entry.isFile() && accept(id)) result.add(id)
  }
}

async function writeTemp(dir, content, mode) {
  const tmp = join(dir, '.journal-' + randomUUID())
  const fd = await open(tmp, 'wx', mode)
  try {
    await fd.writeFile(content)
    await fd.sync()
  } catch (e) {
    await fd.close().catch(() => {})
    await unlink(tmp).catch(() => {})
    throw e
  }
  await fd.close()
  return tmp
}

export class Journal {
  constructor(root, options = {}) {
    this.root = root
    this.folder = options.folder || '具身学习日志'
    this.label = options.label || this.folder
    this.groups = Array.isArray(options.groups) && options.groups.length ? [...options.groups] : [...folders]
    this.base = join(root, this.folder)
    this.cache = new Map()
  }
  today() {
    return '每日日志/' + dateFormat.format(new Date()) + '.md'
  }
  async checked(id) {
    const file = resolve(this.base, id)
    if (!file.startsWith(this.base + '/') || (await realpath(file).catch(() => '')) !== file)
      throw Error('文件已移动或不可访问')
    return file
  }
  async catalog() {
    await this.checkedRoot()
    const docs = new Set(),
      assets = new Set()
    await Promise.all(this.groups.map((f) => scan(this.base, f, (id) => id.endsWith('.md'), docs)))
    await scan(this.base, 'attachments', (id) => mime.has(extname(id).toLowerCase()), assets)
    const entries = new Map()
    for (const id of docs) {
      const file = await this.checked(id),
        info = await stat(file)
      const stamp = [info.mtimeMs, info.ctimeMs, info.size, info.ino].join('/')
      let item = this.cache.get(id)
      if (item?.stamp !== stamp) {
        const raw = await readFile(file, 'utf8')
        const title = basename(id, '.md')
        const split = splitFrontmatter(raw)
        const cleaned = stripDuplicateLeadingH1(split.body, title)
        const body = cleaned.body
        const group = id.split('/')[0]
        const sourceHash = contentSourceHash(title, body)
        item = {
          id,
          title,
          group,
          stamp,
          raw,
          frontmatter: split.frontmatter,
          frontmatterRaw: split.frontmatterRaw,
          frontmatterWarning: split.warning,
          body,
          strippedTitle: cleaned.stripped,
          revision: digest(raw),
          bodyRevision: digest(body),
          sourceHash,
          metadata: extractMetadata(split.frontmatter, sourceHash, { title, group }),
          ...parseDocument(body),
        }
        this.cache.set(id, item)
      }
      entries.set(id, item)
    }
    for (const key of this.cache.keys()) if (!docs.has(key)) this.cache.delete(key)
    return { entries, assets }
  }
  async checkedRoot() {
    if ((await realpath(this.base).catch(() => '')) !== this.base) throw Error(`找不到${this.label}目录`)
  }
  resolveRef(from, raw, { entries, assets }) {
    if (/^https?:\/\//i.test(raw)) return { kind: 'web', url: raw, paper: identity(raw) }
    let ref
    try {
      ref = decodeURIComponent(raw)
    } catch {
      return null
    }
    if (/^(?:\/|[a-z][a-z0-9+.-]*:)|[\\\x00]/i.test(ref)) return null
    const hash = ref.indexOf('#'),
      path = hash < 0 ? ref : ref.slice(0, hash)
    const anchor = hash < 0 ? '' : ref.slice(hash + 1)
    const id = path ? toPosix(relative(this.base, resolve(this.base, dirname(from), path))) : from
    const note = /^\.\.\/data\/user\/notes\/views\/(note-[\w-]+)\.md$/.exec(id)
    if (note) return { kind: 'note', id: note[1] }
    function target(key) {
      if (entries.has(key)) return { kind: 'doc', id: key, anchor }
      if (assets.has(key))
        return { kind: 'asset', id: key, image: mime.get(extname(key).toLowerCase()).startsWith('image/') }
    }
    for (const key of [id, id + '.md', path, path + '.md']) {
      const hit = target(key)
      if (hit) return hit
    }
    if (!path || path.includes('/')) return null
    const matches = [...entries.keys(), ...assets].filter(
      (key) => basename(key) === path || basename(key, '.md') === path,
    )
    return matches.length === 1 ? target(matches[0]) : null
  }
  stats({ entries }) {
    let fresh = 0,
      stale = 0,
      missing = 0
    for (const entry of entries.values()) {
      if (!entry.body.trim()) continue
      if (entry.metadata.status === 'fresh') fresh++
      else if (entry.metadata.status === 'stale') stale++
      else missing++
    }
    return { total: fresh + stale + missing, fresh, stale, missing }
  }
  list({ entries }, query = '') {
    const q = String(query).trim().toLocaleLowerCase()
    const terms = q ? q.split(/\s+/).filter(Boolean) : []
    const rows = []
    for (const entry of entries.values()) {
      const { id, group, title, body, headings, metadata, frontmatter } = entry
      const titleLower = title.toLocaleLowerCase()
      const bodyLower = body.toLocaleLowerCase()
      const tagsText = metadata.tags.join(' ')
      const keywordsText = metadata.retrieval_keywords.join(' ')
      const topicsText = metadata.topics.join(' ')
      const problemsText = metadata.research_problems.join(' ')
      const entitiesText = metadata.entities.join(' ')
      const aliasesText = [
        ...(Array.isArray(frontmatter?.title_aliases) ? frontmatter.title_aliases : []),
        ...(Array.isArray(frontmatter?.aliases) ? frontmatter.aliases : []),
      ]
        .filter((x) => typeof x === 'string')
        .join(' ')
      const questionsText = metadata.retrieval_questions.join(' ')
      const summaryText = metadata.retrieval_summary || ''
      const structuredLower = [metadata.type, aliasesText, tagsText, keywordsText, topicsText, problemsText, entitiesText]
        .join(' ')
        .toLocaleLowerCase()
      const semanticLower = [summaryText, questionsText].join(' ').toLocaleLowerCase()
      let score = 0
      if (terms.length) {
        let matchedAll = true
        for (const term of terms) {
          const inTitle = titleLower.includes(term)
          const inStructured = structuredLower.includes(term)
          const inSemantic = semanticLower.includes(term)
          const inBody = bodyLower.includes(term)
          if (!inTitle && !inStructured && !inSemantic && !inBody) {
            matchedAll = false
            break
          }
          if (inTitle) score += 8
          if (inStructured) score += 5
          if (inSemantic) score += 3
          if (inBody) score += 1
        }
        if (!matchedAll) continue
      }
      let at = -1
      if (q) {
        at = bodyLower.indexOf(q)
        if (at < 0) {
          for (const term of terms) {
            const idx = bodyLower.indexOf(term)
            if (idx >= 0) {
              at = idx
              break
            }
          }
        }
      }
      const line = at < 0 ? -1 : body.slice(0, at).split('\n').length - 1
      const heading = headings.findLast((h) => h.line <= line)?.title || ''
      let snippet = at < 0 ? '' : body.slice(Math.max(0, at - 30), at + 85).replace(/\s+/g, ' ')
      let matchField = at >= 0 ? 'body' : ''
      if (q && !snippet) {
        const metaCandidates = [
          ['tag', '标签', metadata.tags.join(' · ')],
          ['keyword', '关键词', metadata.retrieval_keywords.join(' · ')],
          ['topic', '主题', metadata.topics.join(' · ')],
          ['problem', '研究问题', metadata.research_problems.join(' · ')],
          ['entity', '实体', metadata.entities.join(' · ')],
          ['summary', '摘要', summaryText],
          ['question', '问题', metadata.retrieval_questions.join(' / ')],
        ]
        const hit = metaCandidates.find(([, , val]) =>
          terms.some((term) => val.toLocaleLowerCase().includes(term)),
        )
        if (hit) {
          matchField = hit[0]
          snippet = `${hit[1]}：${hit[2].slice(0, 100)}`
        } else if (summaryText) {
          matchField = 'title'
          snippet = summaryText.slice(0, 100)
        }
      }
      rows.push({
        id,
        group,
        type: metadata.type,
        title,
        heading,
        snippet,
        matchField,
        metaStatus: metadata.status,
        retrieval_summary: summaryText,
        summary: summaryText,
        tags: metadata.tags,
        retrieval_keywords: metadata.retrieval_keywords,
        keywords: metadata.retrieval_keywords,
        topics: metadata.topics,
        research_problems: metadata.research_problems,
        entities: metadata.entities,
        retrieval_questions: metadata.retrieval_questions,
        _score: score,
      })
    }
    rows.sort((a, b) => b._score - a._score || b.title.localeCompare(a.title, 'zh-CN', { numeric: true }))
    return rows.map(({ _score, ...row }) => row)
  }
  detail(catalog, id) {
    const entry = catalog.entries.get(id)
    if (!entry && id !== this.today()) throw Error('找不到这篇日志或资料')
    const links = Object.create(null),
      backlinks = []
    for (const ref of entry?.refs || []) links[ref] = this.resolveRef(id, ref, catalog)
    for (const other of catalog.entries.values()) {
      if (
        other.id !== id &&
        other.refs.some((ref) => {
          const dest = this.resolveRef(other.id, ref, catalog)
          return dest?.kind === 'doc' && dest.id === id
        })
      )
        backlinks.push({ id: other.id, title: other.title })
    }
    const title = basename(id, '.md')
    const group = id.split('/')[0]
    return {
      id,
      title,
      group,
      exists: !!entry,
      body: entry?.body ?? '',
      revision: entry?.revision ?? null,
      bodyRevision: entry?.bodyRevision ?? null,
      metadata: entry?.metadata ?? extractMetadata({}, contentSourceHash(title, ''), { title, group }),
      frontmatterWarning: entry?.frontmatterWarning || '',
      sourceBasketId: typeof entry?.frontmatter?.source_basket_id === 'string' ? entry.frontmatter.source_basket_id : '',
      sourceBasketTitle: typeof entry?.frontmatter?.source_basket_title === 'string' ? entry.frontmatter.source_basket_title : '',
      links,
      backlinks,
    }
  }
  async create(group, rawTitle, initialBody = '') {
    if (!this.groups.includes(group)) throw Error('笔记分类无效')
    const title = validateTitle(rawTitle)
    if (typeof initialBody !== 'string' || initialBody.length > 2_000_000) throw Error('正文过长或格式有误')
    await this.checkedRoot()
    const id = toPosix(join(group, title + '.md'))
    const file = resolve(this.base, id)
    if (!file.startsWith(this.base + '/')) throw Error('目标路径无效')
    const dir = dirname(file)
    await mkdir(dir, { recursive: true })
    await this.checked(relative(this.base, dir))
    const release = await lockDirectory(dir)
    let tmp = ''
    try {
      const existing = await stat(file).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)))
      if (existing) throw Error('该分类下已存在同名笔记，请换一个标题')
      tmp = await writeTemp(dir, initialBody, 0o644)
      try {
        await link(tmp, file)
      } catch (e) {
        if (e.code === 'EEXIST') throw Error('该分类下已存在同名笔记，请换一个标题')
        throw e
      }
      this.cache.delete(id)
      const split = splitFrontmatter(initialBody)
      const cleanBody = stripDuplicateLeadingH1(split.body, title).body
      return {
        id,
        title,
        group,
        revision: digest(initialBody),
        bodyRevision: digest(cleanBody),
        sourceHash: contentSourceHash(title, cleanBody),
      }
    } finally {
      try {
        if (tmp)
          await unlink(tmp).catch((e) => {
            if (e.code !== 'ENOENT') throw e
          })
      } finally {
        await release()
      }
    }
  }
  async save(id, expected, body) {
    if (typeof body !== 'string' || body.length > 2_000_000) throw Error('正文过长或格式有误')
    const data = await this.catalog()
    const before = this.detail(data, id)
    if (before.revision !== expected && before.bodyRevision !== expected)
      throw Error('原文件已变化，请重新核对后保存')
    const path = join(this.base, id),
      dir = dirname(path)
    if (!before.exists) {
      if (!body.trim()) throw Error('请先写入日志内容')
      if (id !== this.today()) throw Error('只支持创建今日日志')
      await mkdir(dir, { recursive: true })
    }
    await this.checked(relative(this.base, dir))
    const release = await lockDirectory(dir)
    let tmp = ''
    try {
      const title = basename(id, '.md')
      let latestFrontmatter = {}
      let rawPrefixOnWarning = ''
      let lineBreak = body.includes('\r\n') ? '\r\n' : '\n'
      let mode = 0o644
      if (before.exists) {
        const checkedPath = await this.checked(id)
        mode = (await stat(checkedPath)).mode
        const diskRaw = await readFile(checkedPath, 'utf8')
        const split = splitFrontmatter(diskRaw)
        const diskBody = stripDuplicateLeadingH1(split.body, title).body
        if (digest(diskRaw) !== expected && digest(diskBody) !== expected)
          throw Error('原文件已变化，请重新核对后保存')
        latestFrontmatter = split.frontmatter
        if (split.warning) rawPrefixOnWarning = diskRaw.slice(0, diskRaw.length - split.body.length)
        if (diskRaw.includes('\r\n')) lineBreak = '\r\n'
      }
      const nextRaw = rawPrefixOnWarning
        ? rawPrefixOnWarning + body
        : composeFrontmatter(latestFrontmatter, body, lineBreak)
      tmp = await writeTemp(dir, nextRaw, mode)
      if (before.exists) {
        await rename(tmp, path)
        tmp = ''
      } else {
        // Exclusive creation also protects an entry created concurrently in another editor.
        try {
          await link(tmp, path)
        } catch (e) {
          if (e.code === 'EEXIST') throw Error('原文件已变化，请重新核对后保存')
          throw e
        }
      }
      this.cache.delete(id)
      const sourceHash = contentSourceHash(title, body)
      return {
        id,
        revision: digest(nextRaw),
        bodyRevision: digest(body),
        sourceHash,
      }
    } finally {
      try {
        if (tmp)
          await unlink(tmp).catch((e) => {
            if (e.code !== 'ENOENT') throw e
          })
      } finally {
        await release()
      }
    }
  }
  async saveMetadata(id, metadataPatch, { sourceHash, generator = 'manual', updatedAt } = {}) {
    const data = await this.catalog()
    if (!data.entries.has(id)) throw Error('找不到这篇日志，请先保存正文')
    const file = await this.checked(id)
    const dir = dirname(file)
    const release = await lockDirectory(dir)
    let tmp = ''
    try {
      const checkedPath = await this.checked(id)
      const mode = (await stat(checkedPath)).mode
      const diskRaw = await readFile(checkedPath, 'utf8')
      const title = basename(id, '.md')
      const group = id.split('/')[0]
      const split = splitFrontmatter(diskRaw)
      const cleanBody = stripDuplicateLeadingH1(split.body, title).body
      const currentHash = contentSourceHash(title, cleanBody)
      const effectiveHash = sourceHash || currentHash
      const nextFrontmatter = mergeFrontmatter(split.frontmatter, metadataPatch, {
        sourceHash: effectiveHash,
        generator,
        updatedAt,
        title,
        group,
      })
      const lineBreak = diskRaw.includes('\r\n') ? '\r\n' : '\n'
      const nextRaw = composeFrontmatter(nextFrontmatter, cleanBody, lineBreak)
      tmp = await writeTemp(dir, nextRaw, mode)
      await rename(tmp, checkedPath)
      tmp = ''
      this.cache.delete(id)
      return {
        id,
        revision: digest(nextRaw),
        bodyRevision: digest(cleanBody),
        metadata: extractMetadata(nextFrontmatter, currentHash, { title, group }),
      }
    } finally {
      try {
        if (tmp)
          await unlink(tmp).catch((e) => {
            if (e.code !== 'ENOENT') throw e
          })
      } finally {
        await release()
      }
    }
  }
  async rename(id, expected, rawTitle) {
    const newTitle = validateTitle(rawTitle)
    const catalog = await this.catalog()
    const before = catalog.entries.get(id)
    if (!before) throw Error('请先保存正文后再修改标题')
    if (before.revision !== expected && before.bodyRevision !== expected)
      throw Error('原文件已变化，请重新核对后再重命名')
    const dirRel = dirname(id)
    const nextId = toPosix(join(dirRel, newTitle + '.md'))
    if (nextId === id) {
      return {
        oldId: id,
        id,
        title: newTitle,
        revision: before.revision,
        bodyRevision: before.bodyRevision,
        updatedFiles: 0,
        updatedRefs: 0,
      }
    }
    const nextPath = resolve(this.base, nextId)
    if (!nextPath.startsWith(this.base + '/')) throw Error('目标路径无效')
    const oldPath = await this.checked(id)
    const oldDir = dirname(oldPath)
    const release = await lockDirectory(oldDir)
    let tmp = '',
      nextRaw = '',
      cleanBody = ''
    try {
      const checkedOld = await this.checked(id)
      const oldStat = await stat(checkedOld)
      const existingTarget = await stat(nextPath).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)))
      const caseOnly = existingTarget && existingTarget.ino === oldStat.ino && existingTarget.dev === oldStat.dev
      if (existingTarget && !caseOnly) throw Error('已存在同名笔记，请换一个标题')
      const diskRaw = await readFile(checkedOld, 'utf8')
      const oldTitle = basename(id, '.md')
      const split = splitFrontmatter(diskRaw)
      cleanBody = stripDuplicateLeadingH1(split.body, oldTitle).body
      if (digest(diskRaw) !== expected && digest(cleanBody) !== expected)
        throw Error('原文件已变化，请重新核对后再重命名')
      const lineBreak = diskRaw.includes('\r\n') ? '\r\n' : '\n'
      const nextFrontmatter =
        split.frontmatter && Object.prototype.hasOwnProperty.call(split.frontmatter, 'title')
          ? { ...split.frontmatter, title: newTitle }
          : split.frontmatter
      nextRaw = composeFrontmatter(nextFrontmatter, cleanBody, lineBreak)
      if (caseOnly) {
        tmp = await writeTemp(oldDir, nextRaw, oldStat.mode)
        await rename(tmp, checkedOld)
        tmp = ''
        await rename(checkedOld, nextPath)
      } else {
        tmp = await writeTemp(oldDir, nextRaw, oldStat.mode)
        try {
          await link(tmp, nextPath)
        } catch (e) {
          if (e.code === 'EEXIST') throw Error('已存在同名笔记，请换一个标题')
          throw e
        }
        await unlink(checkedOld)
      }
      this.cache.delete(id)
      this.cache.delete(nextId)
    } finally {
      try {
        if (tmp)
          await unlink(tmp).catch((e) => {
            if (e.code !== 'ENOENT') throw e
          })
      } finally {
        await release()
      }
    }
    let updatedFiles = 0,
      updatedRefs = 0
    for (const other of catalog.entries.values()) {
      if (other.id === id) continue
      const hasMatchingRef = other.refs.some((ref) => {
        const dest = this.resolveRef(other.id, ref, catalog)
        return dest?.kind === 'doc' && dest.id === id
      })
      if (!hasMatchingRef) continue
      const otherPath = await this.checked(other.id).catch(() => null)
      if (!otherPath) continue
      const releaseOther = await lockDirectory(dirname(otherPath))
      let otherTmp = ''
      try {
        const diskOther = await readFile(otherPath, 'utf8')
        const splitOther = splitFrontmatter(diskOther)
        const { text: nextOtherBody, count } = rewriteJournalLinks(
          splitOther.body,
          other.id,
          id,
          nextId,
          catalog,
          this.resolveRef.bind(this),
        )
        if (count > 0 && nextOtherBody !== splitOther.body) {
          const prefix = diskOther.slice(0, diskOther.length - splitOther.body.length)
          const composed = prefix + nextOtherBody
          const otherMode = (await stat(otherPath)).mode
          otherTmp = await writeTemp(dirname(otherPath), composed, otherMode)
          await rename(otherTmp, otherPath)
          otherTmp = ''
          this.cache.delete(other.id)
          updatedFiles++
          updatedRefs += count
        }
      } finally {
        try {
          if (otherTmp)
            await unlink(otherTmp).catch((e) => {
              if (e.code !== 'ENOENT') throw e
            })
        } finally {
          await releaseOther()
        }
      }
    }
    return {
      oldId: id,
      id: nextId,
      title: newTitle,
      revision: digest(nextRaw),
      bodyRevision: digest(cleanBody),
      updatedFiles,
      updatedRefs,
    }
  }
  async remove(id, revision) {
    const { entries } = await this.catalog()
    if (!entries.has(id)) throw Error('找不到要删除的日志')
    const file = await this.checked(id)
    const release = await lockDirectory(dirname(file))
    try {
      const diskRaw = await readFile(await this.checked(id), 'utf8')
      const title = basename(id, '.md')
      const cleanBody = stripDuplicateLeadingH1(splitFrontmatter(diskRaw).body, title).body
      if (digest(diskRaw) !== revision && digest(cleanBody) !== revision)
        throw Error('原文件已变化，请核对最新内容后再删除')
      await mkdir(join(this.base, '.trash'), { recursive: true })
      const trash = await this.checked('.trash')
      const folder = join(trash, randomUUID())
      await mkdir(folder)
      const target = join(folder, id)
      await mkdir(dirname(target), { recursive: true })
      await rename(file, target)
      this.cache.delete(id)
      return { id, trashPath: toPosix(relative(this.base, target)) }
    } finally {
      await release()
    }
  }
  async revealTarget(id = '') {
    await this.checkedRoot()
    if (!id) {
      return { targetPath: this.base, dirPath: this.base, kind: 'dir' }
    }
    if (typeof id !== 'string' || /[\x00\\]/.test(id)) throw Error('笔记路径无效')
    const segments = id.split('/')
    if (
      segments.length < 2 ||
      !this.groups.includes(segments[0]) ||
      !id.endsWith('.md') ||
      segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))
    ) {
      throw Error('笔记路径无效')
    }
    const file = resolve(this.base, id)
    if (!file.startsWith(this.base + sep)) throw Error('笔记路径无效')
    const realFile = await realpath(file).catch((e) => (e.code === 'ENOENT' ? '' : Promise.reject(e)))
    if (realFile) {
      if (realFile !== file) throw Error('文件已移动或不可访问')
      const st = await stat(file)
      if (!st.isFile()) throw Error('文件已移动或不可访问')
      return { targetPath: file, dirPath: dirname(file), kind: 'file' }
    }
    let dir = dirname(file)
    while (dir.startsWith(this.base + sep)) {
      const realDir = await realpath(dir).catch((e) => (e.code === 'ENOENT' ? '' : Promise.reject(e)))
      if (realDir) {
        if (realDir !== dir) throw Error('文件已移动或不可访问')
        const st = await stat(dir)
        if (!st.isDirectory()) throw Error('文件已移动或不可访问')
        return { targetPath: dir, dirPath: dir, kind: 'dir' }
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return { targetPath: this.base, dirPath: this.base, kind: 'dir' }
  }
  async asset(id) {
    if (
      typeof id !== 'string' ||
      !id.startsWith('attachments/') ||
      id.split('/').some((s) => !s || s.startsWith('.')) ||
      !mime.has(extname(id).toLowerCase())
    )
      throw Error('附件路径无效')
    const fd = await open(await this.checked(id), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      if (!(await fd.stat()).isFile()) throw Error('附件不存在')
      return { bytes: await fd.readFile(), type: mime.get(extname(id).toLowerCase()) }
    } finally {
      await fd.close()
    }
  }
}
