import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { readdir, readFile, realpath, stat, open, rename, link, unlink, mkdir } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, relative } from 'node:path'
import lockfile from 'proper-lockfile'
import MarkdownIt from 'markdown-it'
import { journalWiki } from './journal-links.mjs'
import { identity } from './paper-catalog.mjs'

const parser = new MarkdownIt({ html: false }).use(journalWiki)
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
  }),
)
const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
const digest = (text) => createHash('sha256').update(text).digest('hex')
function parseDocument(text) {
  const refs = new Set(),
    headings = []
  const blocks = parser.parse(text, { journal: true })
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
async function scan(base, sub, accept, result) {
  const dir = join(base, sub)
  if ((await realpath(dir).catch(() => '')) !== dir) return
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const id = join(sub, entry.name)
    if (entry.isDirectory()) await scan(base, id, accept, result)
    else if (entry.isFile() && accept(id)) result.add(id)
  }
}
export class Journal {
  constructor(root) {
    this.root = root
    this.base = join(root, '具身学习日志')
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
    await Promise.all(folders.map((f) => scan(this.base, f, (id) => id.endsWith('.md'), docs)))
    await scan(this.base, 'attachments', (id) => mime.has(extname(id).toLowerCase()), assets)
    const entries = new Map()
    for (const id of docs) {
      const file = await this.checked(id),
        info = await stat(file)
      const stamp = [info.mtimeMs, info.ctimeMs, info.size, info.ino].join('/')
      let item = this.cache.get(id)
      if (item?.stamp !== stamp) {
        const body = await readFile(file, 'utf8')
        item = {
          id,
          title: basename(id, '.md'),
          group: id.split('/')[0],
          stamp,
          body,
          revision: digest(body),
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
    if ((await realpath(this.base).catch(() => '')) !== this.base) throw Error('找不到具身学习日志目录')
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
    const id = path ? relative(this.base, resolve(this.base, dirname(from), path)) : from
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
  list({ entries }, query = '') {
    const q = String(query).trim().toLocaleLowerCase()
    return [...entries.values()]
      .sort((a, b) => b.title.localeCompare(a.title, 'zh-CN', { numeric: true }))
      .flatMap(({ id, group, title, body, headings }) => {
        const at = q ? body.toLocaleLowerCase().indexOf(q) : -1
        if (q && at < 0 && !title.toLocaleLowerCase().includes(q)) return []
        const line = at < 0 ? -1 : body.slice(0, at).split('\n').length - 1
        const heading = headings.findLast((h) => h.line <= line)?.title || ''
        return [
          {
            id,
            group,
            title,
            heading,
            snippet: at < 0 ? '' : body.slice(Math.max(0, at - 30), at + 85).replace(/\s+/g, ' '),
          },
        ]
      })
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
    return {
      id,
      title: basename(id, '.md'),
      group: id.split('/')[0],
      exists: !!entry,
      body: entry?.body ?? '',
      revision: entry?.revision ?? null,
      links,
      backlinks,
    }
  }
  async save(id, expected, body) {
    if (typeof body !== 'string' || body.length > 2_000_000) throw Error('正文过长或格式有误')
    const data = await this.catalog()
    const before = this.detail(data, id)
    if (before.revision !== expected) throw Error('原文件已变化，请重新核对后保存')
    const path = join(this.base, id),
      dir = dirname(path)
    if (!before.exists) {
      if (!body.trim()) throw Error('请先写入日志内容')
      if (id !== this.today()) throw Error('只支持创建今日日志')
      await mkdir(dir, { recursive: true })
    }
    await this.checked(relative(this.base, dir))
    const release = await lockfile.lock(dir, { retries: { retries: 8, minTimeout: 35, maxTimeout: 180 } })
    const tmp = join(dir, '.journal-' + randomUUID())
    try {
      const mode = before.exists ? (await stat(await this.checked(id))).mode : 0o644
      await (async () => {
        const fd = await open(tmp, 'wx', mode)
        try {
          await fd.writeFile(body)
          await fd.sync()
        } finally {
          await fd.close()
        }
      })()
      if (before.exists) {
        if (digest(await readFile(await this.checked(id))) !== expected)
          throw Error('原文件已变化，请重新核对后保存')
        await rename(tmp, path)
      } else {
        // Exclusive creation also protects an entry created concurrently in another editor.
        try {
          await link(tmp, path)
        } catch (e) {
          if (e.code === 'EEXIST') throw Error('原文件已变化，请重新核对后保存')
          throw e
        }
      }
      return { id, revision: digest(body) }
    } finally {
      try {
        await unlink(tmp).catch((e) => {
          if (e.code !== 'ENOENT') throw e
        })
      } finally {
        await release()
      }
    }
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
