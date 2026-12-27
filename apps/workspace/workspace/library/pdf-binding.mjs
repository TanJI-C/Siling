// Local PDF discovery, paper-item binding, upload/download, PyMuPDF bbox indexing, and pdfjs-dist asset serving.

import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const WORKSPACE_DIR = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN_ROOT = resolve(WORKSPACE_DIR, '../..')
const INDEX_SCRIPT = join(WORKSPACE_DIR, 'pdf-index.py')

export const PDF_ALLOWED_ROOTS = [
  'papers',
  'data/processed/documents',
  'data/output/readings',
  'data/user/notes/attachments',
  'data/user/paper-pdfs',
]

export const MAX_PDF_BYTES = 100 * 1024 * 1024 // 100 MiB

const ARXIV_ID_RE = /(?:^|[^0-9])(\d{4}\.\d{4,5})(?:v\d+)?(?=$|[^0-9])/g

const norm = (value) =>
  String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\.pdf$/i, '')
    .replace(/[^a-z0-9\p{Script=Han}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

export function extractArxivIds(text) {
  if (!text) return []
  const ids = new Set()
  for (const match of String(text).matchAll(ARXIV_ID_RE)) {
    ids.add(match[1])
  }
  return [...ids]
}

async function walkPdfs(dir, root, out) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'EACCES') return
    throw e
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await walkPdfs(full, root, out)
    } else if (entry.isFile() && /\.pdf$/i.test(entry.name)) {
      const rel = relative(root, full).split(sep).join('/')
      const parent = basename(dir)
      const arxivIds = [...new Set([...extractArxivIds(entry.name), ...extractArxivIds(parent)])]
      out.push({
        path: full,
        relPath: rel,
        name: entry.name,
        parent,
        arxivIds,
        normName: norm(entry.name),
      })
    }
  }
}

export async function scanLocalPdfs(root) {
  const items = []
  for (const base of ['papers', 'data/processed/documents', 'data/user/paper-pdfs']) {
    await walkPdfs(join(root, base), root, items)
  }
  const byArxiv = new Map()
  const byNormName = new Map()
  for (const item of items) {
    for (const id of item.arxivIds) {
      const key = 'arxiv:' + id
      if (!byArxiv.has(key)) byArxiv.set(key, [])
      byArxiv.get(key).push(item)
    }
    if (item.normName && item.normName !== 'paper') {
      if (!byNormName.has(item.normName)) byNormName.set(item.normName, [])
      byNormName.get(item.normName).push(item)
    }
  }
  // Prefer curated files in papers/ over generated copies in data/processed/documents/
  const rank = (item) =>
    item.relPath.startsWith('papers/待读/')
      ? 0
      : item.relPath.startsWith('papers/')
        ? 1
        : item.relPath.startsWith('data/user/paper-pdfs/')
          ? 2
          : 3
  for (const list of byArxiv.values()) list.sort((a, b) => rank(a) - rank(b))
  items.sort((a, b) => rank(a) - rank(b) || a.relPath.localeCompare(b.relPath))
  return { items, byArxiv, byNormName }
}

function titleWords(text) {
  return new Set(
    norm(text)
      .split(' ')
      .filter((w) => w.length >= 3 && !['the', 'for', 'with', 'and', 'from', 'via', 'using', 'paper'].includes(w)),
  )
}

export function autoMatchLocalPdf(paper, pdfInventory) {
  if (!pdfInventory) return null
  // 1. Collect all arXiv IDs from paperId and URLs
  const arxivKeys = new Set()
  if (paper.paperId && /^arxiv:/i.test(paper.paperId)) {
    arxivKeys.add(paper.paperId.toLowerCase().replace(/v\d+$/, ''))
  }
  for (const url of paper.urls || []) {
    for (const id of extractArxivIds(url)) arxivKeys.add('arxiv:' + id)
  }
  for (const key of arxivKeys) {
    const hits = pdfInventory.byArxiv.get(key)
    if (hits?.length) {
      const chosen = hits[0]
      return {
        path: chosen.path,
        source: chosen.relPath.startsWith('data/processed/documents/') ? 'processed' : 'auto',
      }
    }
  }

  // 2. Unambiguous title match (exact normalized title or very high token overlap on non-generic filenames)
  const normTitle = norm(paper.title)
  if (!normTitle || normTitle.length < 6) return null
  const exact = pdfInventory.byNormName.get(normTitle)
  if (exact?.length === 1) return { path: exact[0].path, source: 'auto' }

  const targetWords = titleWords(paper.title)
  if (targetWords.size < 3) return null
  let best = null
  let runnerUp = 0
  for (const item of pdfInventory.items) {
    if (item.normName === 'paper' || item.normName.length < 8) continue
    const words = titleWords(item.name)
    if (words.size < 3) continue
    let overlap = 0
    for (const w of targetWords) if (words.has(w)) overlap++
    const score = overlap / Math.max(targetWords.size, words.size)
    if (score >= 0.72) {
      if (!best || score > best.score) {
        runnerUp = best ? best.score : 0
        best = { item, score }
      } else if (score > runnerUp) {
        runnerUp = score
      }
    }
  }
  if (best && best.score - runnerUp >= 0.12) {
    return { path: best.item.path, source: 'auto' }
  }
  return null
}

export function filterPdfCandidates(pdfInventory, query = '', currentPath = null, limit = 80) {
  if (!pdfInventory) return []
  const q = norm(query)
  const terms = q ? q.split(' ').filter(Boolean) : []
  const list = []
  for (const item of pdfInventory.items) {
    if (terms.length) {
      const hay = norm(item.relPath)
      if (!terms.every((t) => hay.includes(t))) continue
    }
    list.push({
      path: item.relPath,
      name: item.name,
      dir: item.relPath.includes('/') ? item.relPath.slice(0, item.relPath.lastIndexOf('/')) : '',
      arxivIds: item.arxivIds,
      bound: Boolean(currentPath && item.path === currentPath),
    })
    if (list.length >= limit) break
  }
  return list
}

export function deriveDownloadUrl(paper, explicitUrl = '') {
  const candidates = [explicitUrl, ...(paper.urls || [])].filter(Boolean)
  for (const raw of candidates) {
    let u
    try {
      u = new URL(raw)
    } catch {
      continue
    }
    if (!['https:', 'http:'].includes(u.protocol)) continue
    const host = u.hostname.replace(/^www\./, '').toLowerCase()
    if (host === 'arxiv.org' || host === 'alphaxiv.org') {
      const m = u.pathname.match(/^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?\/?$/i)
      if (m) return `https://arxiv.org/pdf/${m[1]}.pdf`
    }
    if (/\.pdf$/i.test(u.pathname)) return u.href
  }
  if (paper.paperId && /^arxiv:(.+)$/i.test(paper.paperId)) {
    const id = paper.paperId.replace(/^arxiv:/i, '')
    return `https://arxiv.org/pdf/${id}.pdf`
  }
  return null
}

function sanitizePdfFilename(name, fallbackId) {
  const base = basename(String(name || '')).replace(/\.pdf$/i, '')
  const cleaned = base
    .replace(/[/\\:*?"<>|\0]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
  return (cleaned || fallbackId || 'paper') + '.pdf'
}

function assertValidPdfBytes(bytes) {
  if (!bytes || bytes.length < 8) throw Error('文件内容为空或过短，不是有效的 PDF')
  if (bytes.length > MAX_PDF_BYTES) throw Error('PDF 文件超过 100 MB 大小限制')
  // Check "%PDF-" magic bytes within first 1024 bytes (some PDFs have leading whitespace/BOM)
  const head = Buffer.from(bytes.subarray(0, Math.min(1024, bytes.length))).toString('latin1')
  if (!head.includes('%PDF-')) throw Error('文件内容不是有效的 PDF（缺少 %PDF- 文件头）')
}

export async function savePdfBytesForPaper(root, paper, filename, bytes) {
  assertValidPdfBytes(bytes)
  const dir = join(root, 'data/user/paper-pdfs')
  await mkdir(dir, { recursive: true })
  const safeName = sanitizePdfFilename(filename || paper.title, paper.id)
  const prefix = paper.id.slice(0, 8)
  const finalName = safeName.startsWith(prefix + '-') ? safeName : `${prefix}-${safeName}`
  const target = join(dir, finalName)
  const tmp = `${target}.${randomUUID()}.tmp`
  await writeFile(tmp, bytes, { mode: 0o600 })
  await rename(tmp, target)
  return {
    absPath: target,
    relPath: relative(root, target).split(sep).join('/'),
  }
}

async function findDuplicatePdfBySha256(root, bytes) {
  const digest = createHash('sha256').update(bytes).digest('hex')
  const targetSize = bytes.length
  const candidateDirs = ['papers/inbox', 'data/user/paper-pdfs', 'papers']
  const seen = new Set()
  const stack = []
  for (const relBase of candidateDirs) {
    stack.push(join(root, relBase))
  }
  while (stack.length) {
    const dir = stack.pop()
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'EACCES') continue
      throw e
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile() && /\.pdf$/i.test(entry.name)) {
        const real = await realpath(full).catch(() => null)
        if (!real || seen.has(real)) continue
        seen.add(real)
        const info = await stat(real).catch(() => null)
        if (!info || info.size !== targetSize) continue
        const existingBytes = await readFile(real).catch(() => null)
        if (!existingBytes || existingBytes.length !== targetSize) continue
        if (createHash('sha256').update(existingBytes).digest('hex') === digest) {
          return {
            absPath: real,
            relPath: relative(root, real).split(sep).join('/'),
            sha256: digest,
            deduped: true,
          }
        }
      }
    }
  }
  return null
}

export { findDuplicatePdfBySha256 }

export async function downloadPdfForPaper(root, paper, explicitUrl = '') {
  const url = deriveDownloadUrl(paper, explicitUrl)
  if (!url) throw Error('未找到可下载的 arXiv 或直链 PDF 地址，请手动上传或绑定本地 PDF')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60_000)
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'User-Agent': 'LibraryResearchWorkspace/1.0 (local research library)' },
    })
    if (!res.ok) throw Error(`下载 PDF 失败（HTTP ${res.status}）`)
    const len = Number(res.headers.get('content-length') || 0)
    if (len > MAX_PDF_BYTES) throw Error('远程 PDF 超过 100 MB 大小限制')
    const buf = Buffer.from(await res.arrayBuffer())
    assertValidPdfBytes(buf)
    const existing = await findDuplicatePdfBySha256(root, buf)
    if (existing) {
      return { absPath: existing.absPath, relPath: existing.relPath, deduped: true, url }
    }
    const slug = paper.paperId ? paper.paperId.replace(/[^a-zA-Z0-9._-]+/g, '_') : paper.title
    const saved = await savePdfBytesForPaper(root, paper, slug + '.pdf', buf)
    return { ...saved, url }
  } catch (e) {
    if (e.name === 'AbortError') throw Error('下载 PDF 超时，请稍后重试或手动上传')
    throw e
  } finally {
    clearTimeout(timer)
  }
}

// In-memory LRU + disk cache for PyMuPDF block/bbox extraction
const memoryBboxCache = new Map()
const inFlightBbox = new Map()

async function computePdfCacheKey(pdfPath) {
  if (!pdfPath) return null
  try {
    const real = await realpath(pdfPath)
    const info = await stat(real)
    const cacheKey = createHash('sha256')
      .update(`${real}:${info.mtimeMs}:${info.size}`)
      .digest('hex')
      .slice(0, 32)
    return { real, cacheKey }
  } catch {
    return null
  }
}

export async function getPdfBboxIndex(root, pdfPath) {
  const resolved = await computePdfCacheKey(pdfPath)
  if (!resolved) return null
  const { real, cacheKey } = resolved

  if (memoryBboxCache.has(cacheKey)) {
    const cached = memoryBboxCache.get(cacheKey)
    memoryBboxCache.delete(cacheKey)
    memoryBboxCache.set(cacheKey, cached)
    return cached
  }
  if (inFlightBbox.has(cacheKey)) return inFlightBbox.get(cacheKey)

  const job = (async () => {
    const cacheDir = join(root, 'data/tmp/pdf-bbox-cache')
    const cacheFile = join(cacheDir, `${cacheKey}.json`)
    try {
      const raw = await readFile(cacheFile, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && Array.isArray(parsed.pages)) {
        rememberBbox(cacheKey, parsed)
        return parsed
      }
    } catch {
      // Cache miss; compute below.
    }
    try {
      const { stdout } = await execFileAsync('python3', [INDEX_SCRIPT, real], {
        timeout: 45_000,
        maxBuffer: 32 * 1024 * 1024,
      })
      const parsed = JSON.parse(stdout)
      if (!parsed || !Array.isArray(parsed.pages)) return null
      rememberBbox(cacheKey, parsed)
      await mkdir(cacheDir, { recursive: true }).catch(() => {})
      const tmp = `${cacheFile}.${randomUUID()}.tmp`
      await writeFile(tmp, JSON.stringify(parsed), { mode: 0o600 })
        .then(() => rename(tmp, cacheFile))
        .catch(() => {})
      return parsed
    } catch {
      return null
    }
  })().finally(() => {
    inFlightBbox.delete(cacheKey)
  })
  inFlightBbox.set(cacheKey, job)
  return job
}

function rememberBbox(key, value) {
  if (memoryBboxCache.size >= 12) {
    memoryBboxCache.delete(memoryBboxCache.keys().next().value)
  }
  memoryBboxCache.set(key, value)
}

export function formatIndexedPageText(pageEntry) {
  if (!pageEntry?.blocks?.length) return ''
  return pageEntry.blocks.map((block) => `[p${pageEntry.page}-b${block.b}] ${block.text}`).join('\n\n')
}

export function formatPdfBlocksMarkdown(index, { title = '', pdfPath = '' } = {}) {
  const heading = String(title || basename(pdfPath || 'paper')).replace(/\s+/g, ' ').trim()
  const numPages = index?.numPages || index?.pages?.length || 0
  const metaParts = []
  if (pdfPath) metaParts.push(`source: ${pdfPath}`)
  if (numPages) metaParts.push(`pages: ${numPages}`)
  if (index?.engine) metaParts.push(`engine: ${index.engine}`)
  const lines = [`# ${heading}`]
  if (metaParts.length) lines.push(`<!-- ${metaParts.join(' | ')} -->`)
  for (const pageEntry of index?.pages || []) {
    const body = formatIndexedPageText(pageEntry)
    lines.push('', `## Page ${pageEntry.page}`, '', body || '(此页无提取文本)')
  }
  return lines.join('\n') + '\n'
}

export async function peekPdfBlocksMarkdownPath(root, pdfPath) {
  const resolved = await computePdfCacheKey(pdfPath)
  if (!resolved) return null
  const blocksFile = join(root, 'data/tmp/pdf-bbox-cache', `${resolved.cacheKey}.blocks.md`)
  const info = await stat(blocksFile).catch(() => null)
  return info?.isFile() && info.size > 0 ? blocksFile : null
}

export async function exportPdfBlocksMarkdown(root, pdfPath, { title = '', bboxIndex = null } = {}) {
  const resolved = await computePdfCacheKey(pdfPath)
  if (!resolved) return null
  const cacheDir = join(root, 'data/tmp/pdf-bbox-cache')
  const blocksFile = join(cacheDir, `${resolved.cacheKey}.blocks.md`)
  const existing = await stat(blocksFile).catch(() => null)
  if (existing?.isFile() && existing.size > 0) {
    const cachedMeta = memoryBboxCache.get(resolved.cacheKey)
    return {
      path: blocksFile,
      numPages: bboxIndex?.numPages || cachedMeta?.numPages || cachedMeta?.pages?.length || null,
    }
  }
  const index = bboxIndex || (await getPdfBboxIndex(root, resolved.real))
  if (!index?.pages?.length) return null
  const markdown = formatPdfBlocksMarkdown(index, { title, pdfPath: resolved.real })
  await mkdir(cacheDir, { recursive: true })
  const tmp = `${blocksFile}.${randomUUID()}.tmp`
  await writeFile(tmp, markdown, { mode: 0o600 })
  await rename(tmp, blocksFile)
  return { path: blocksFile, numPages: index.numPages || index.pages.length }
}

export async function resolveParsedPaperFile(root, src, { title = '', allowCompute = false } = {}) {
  const pdfAbsPath = src?.pdf || null
  if (src?.markdown) {
    const cachedNumPages = pdfAbsPath
      ? await computePdfCacheKey(pdfAbsPath)
          .then((r) => (r ? memoryBboxCache.get(r.cacheKey)?.numPages || null : null))
          .catch(() => null)
      : null
    return {
      pdfAbsPath,
      parsedPath: src.markdown,
      parsedKind: 'markdown',
      numPages: cachedNumPages,
    }
  }
  if (!pdfAbsPath) {
    return { pdfAbsPath: null, parsedPath: null, parsedKind: null, numPages: null }
  }
  if (allowCompute) {
    const exported = await exportPdfBlocksMarkdown(root, pdfAbsPath, { title }).catch(() => null)
    if (exported?.path) {
      return {
        pdfAbsPath,
        parsedPath: exported.path,
        parsedKind: 'pdf-blocks',
        numPages: exported.numPages || null,
      }
    }
  } else {
    const peeked = await peekPdfBlocksMarkdownPath(root, pdfAbsPath)
    if (peeked) {
      const cachedNumPages = await computePdfCacheKey(pdfAbsPath)
        .then((r) => (r ? memoryBboxCache.get(r.cacheKey)?.numPages || null : null))
        .catch(() => null)
      return { pdfAbsPath, parsedPath: peeked, parsedKind: 'pdf-blocks', numPages: cachedNumPages }
    }
  }
  return { pdfAbsPath, parsedPath: null, parsedKind: null, numPages: null }
}

const PDFJS_KINDS = {
  worker: {
    dir: 'legacy/build',
    allowed: new Set(['pdf.worker.min.mjs', 'pdf.worker.mjs']),
    mime: 'application/javascript; charset=utf-8',
  },
  cMapUrl: { dir: 'cmaps', mime: 'application/octet-stream' },
  standardFontDataUrl: { dir: 'standard_fonts', mime: 'application/octet-stream' },
  wasmUrl: { dir: 'wasm', mime: 'application/wasm' },
}

export async function resolvePdfjsAsset(kind, filename) {
  const spec = PDFJS_KINDS[kind]
  if (!spec) throw Error('无效 PDF.js 资源类型')
  if (!filename || typeof filename !== 'string' || /[/\\\0]/.test(filename) || filename === '.' || filename === '..') {
    throw Error('无效 PDF.js 资源名')
  }
  if (spec.allowed && !spec.allowed.has(filename)) throw Error('不允许访问该 PDF.js 资源')
  const baseDir = await realpath(join(PLUGIN_ROOT, 'node_modules/pdfjs-dist', spec.dir)).catch(() => null)
  if (!baseDir) throw Error('本地 pdfjs-dist 资源不可用')
  const filePath = await realpath(join(baseDir, filename)).catch(() => null)
  if (!filePath || !filePath.startsWith(baseDir + sep)) throw Error('PDF.js 资源不存在')
  const ext = extname(filePath).toLowerCase()
  const mime =
    ext === '.mjs' || ext === '.js'
      ? 'application/javascript; charset=utf-8'
      : ext === '.wasm'
        ? 'application/wasm'
        : spec.mime
  return { filePath, mime }
}
