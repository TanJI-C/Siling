import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { detectMarkdownFeatures, htmlToMarkdown } from './clip-markdown.mjs'

const execFileAsync = promisify(execFile)
const EXTRACT_SCRIPT = fileURLToPath(new URL('./clip-extract.py', import.meta.url))

export const MAX_FILES_PER_DROP = 12
export const MAX_ATTACHMENT_COPY_BYTES = 50 * 1024 * 1024 // 50 MB
export const MAX_BROWSER_UPLOAD_BYTES = 25 * 1024 * 1024 // 25 MB

const SKIPPED_DIR_NAMES = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'build',
  'dist',
  '.DS_Store',
  '.worktrees',
  '.next',
])

const CODE_LANG_BY_EXT = {
  '.swift': 'swift',
  '.py': 'python',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.json': 'json',
  '.jsonl': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.xml': 'xml',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'zsh',
  '.sql': 'sql',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.rb': 'ruby',
  '.php': 'php',
  '.r': 'r',
  '.tex': 'latex',
  '.bib': 'bibtex',
  '.csv': 'csv',
  '.tsv': 'tsv',
  '.ini': 'ini',
  '.conf': 'text',
  '.env': 'bash',
  '.log': 'text',
  '.dockerfile': 'dockerfile',
}

const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx'])
const PLAIN_TEXT_EXTS = new Set(['.txt', '.text', '.rst', '.org'])
const HTML_EXTS = new Set(['.html', '.htm', '.xhtml'])
const DOCUMENT_EXTS = new Set(['.pdf', '.docx', '.pptx', '.xlsx', '.doc', '.rtf', '.odt', '.webarchive'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.heic', '.tiff', '.tif', '.svg'])

const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.doc': 'application/msword',
  '.rtf': 'application/rtf',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.svg': 'image/svg+xml',
}

const IDE_SCHEMES = new Set(['vscode', 'vscode-insiders', 'cursor', 'antigravity', 'windsurf', 'zed'])

export function mimeTypeForExt(ext) {
  return MIME_BY_EXT[String(ext || '').toLowerCase()] || 'application/octet-stream'
}

export function formatFileSize(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function safeFileName(name) {
  const cleaned = String(name || 'document')
    .replace(/[/\\:\0<>|?*]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)
  return cleaned || 'document'
}

function dynamicFence(body, lang = '') {
  const matches = String(body || '').match(/`{3,}/g) || []
  const maxTicks = matches.reduce((m, s) => Math.max(m, s.length), 2)
  const fence = '`'.repeat(Math.max(3, maxTicks + 1))
  return `${fence}${lang}\n${body}\n${fence}`
}

function looksBinaryBuffer(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 4096))
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true
  }
  return false
}

function unescapeShellPath(input) {
  if (!input.includes('\\')) return input
  return input.replace(/\\([ ()[\]'"&;#@,])/g, '$1')
}

function parseLineRangeFragment(fragment) {
  const raw = String(fragment || '').trim()
  if (!raw) return null
  const m = /^[Ll]?(\d+)(?:-[Ll]?(\d+))?$/.exec(raw)
  if (!m) return null
  const start = Number.parseInt(m[1], 10)
  if (!Number.isFinite(start) || start <= 0) return null
  const end = m[2] ? Number.parseInt(m[2], 10) : null
  return { start, end: end && end >= start ? end : null }
}

function stripWrappingDelimiters(input) {
  let s = String(input || '').trim()
  const pairs = [
    ['`', '`'],
    ['"', '"'],
    ["'", "'"],
    ['<', '>'],
  ]
  let changed = true
  while (changed && s.length >= 2) {
    changed = false
    for (const [open, close] of pairs) {
      if (s.startsWith(open) && s.endsWith(close)) {
        s = s.slice(1, -1).trim()
        changed = true
        break
      }
    }
  }
  return s
}

function normalizePosixPath(rawPath, homeDir = homedir()) {
  let s = String(rawPath || '').trim()
  if (s === '~') s = homeDir
  else if (s.startsWith('~/')) s = join(homeDir, s.slice(2))
  if (!s.startsWith('/')) return ''
  return resolve(s)
}

function parsePathWithRange(rawPath, rawRef, homeDir = homedir()) {
  let candidate = unescapeShellPath(String(rawPath || '').trim())
  if (!candidate) return null
  let lineStart = null
  let lineEnd = null

  const hashIdx = candidate.lastIndexOf('#')
  if (hashIdx > 0) {
    const fragRange = parseLineRangeFragment(candidate.slice(hashIdx + 1))
    if (fragRange) {
      lineStart = fragRange.start
      lineEnd = fragRange.end
      candidate = candidate.slice(0, hashIdx)
    }
  }

  if (lineStart == null) {
    const colonMatch = /^(.*):[Ll]?(\d+)(?::\d+)?(?:-[Ll]?(\d+)(?::\d+)?)?$/.exec(candidate)
    if (colonMatch && colonMatch[1]) {
      const s = Number.parseInt(colonMatch[2], 10)
      const e = colonMatch[3] ? Number.parseInt(colonMatch[3], 10) : null
      if (Number.isFinite(s) && s > 0) {
        candidate = colonMatch[1]
        lineStart = s
        lineEnd = e && e >= s ? e : null
      }
    }
  }

  const normalized = normalizePosixPath(candidate, homeDir)
  if (!normalized || normalized === '/') return null
  return {
    path: normalized,
    ...(lineStart != null ? { lineStart } : {}),
    ...(lineEnd != null ? { lineEnd } : {}),
    rawRef,
  }
}

export function parseSingleLocalPathReference(rawInput, homeDir = homedir()) {
  const original = String(rawInput || '').trim()
  if (!original) return null
  let inner = stripWrappingDelimiters(original)

  // Antigravity `@[/abs/path/file.swift:L72-L86]`
  if (inner.startsWith('@[') && inner.endsWith(']')) {
    inner = inner.slice(2, -1).trim()
    if (!inner) return null
  }

  // Markdown `[label](target)`
  const mdLink = /^\[[^\]\r\n]*\]\(([^)\r\n]+)\)$/.exec(inner)
  if (mdLink) {
    let target = mdLink[1].trim()
    if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim()
    if (!target) return null
    inner = target
  }

  // `file://` or IDE URI schemes
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(inner)
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase()
    if (scheme === 'file') {
      const [beforeHash, fragment] = inner.split('#', 2)
      let body = beforeHash.replace(/^file:\/\/localhost/i, '').replace(/^file:\/\//i, '')
      try {
        body = decodeURIComponent(body)
      } catch {
        // Keep raw if malformed percent encoding
      }
      const fragRange = parseLineRangeFragment(fragment)
      if (fragRange) {
        const normalized = normalizePosixPath(body, homeDir)
        if (!normalized) return null
        return {
          path: normalized,
          lineStart: fragRange.start,
          ...(fragRange.end != null ? { lineEnd: fragRange.end } : {}),
          rawRef: original,
        }
      }
      return parsePathWithRange(body, original, homeDir)
    }
    if (IDE_SCHEMES.has(scheme)) {
      const [beforeHash, fragment] = inner.split('#', 2)
      let rest = beforeHash.slice(schemeMatch[0].length)
      if (rest.toLowerCase().startsWith('file/')) rest = '/' + rest.slice('file/'.length)
      else if (rest.toLowerCase().startsWith('file')) rest = rest.slice('file'.length)
      const qIdx = rest.indexOf('?')
      if (qIdx >= 0) rest = rest.slice(0, qIdx)
      try {
        rest = decodeURIComponent(rest)
      } catch {
        // Keep raw
      }
      const fragRange = parseLineRangeFragment(fragment)
      if (fragRange) {
        const normalized = normalizePosixPath(rest, homeDir)
        if (!normalized) return null
        return {
          path: normalized,
          lineStart: fragRange.start,
          ...(fragRange.end != null ? { lineEnd: fragRange.end } : {}),
          rawRef: original,
        }
      }
      return parsePathWithRange(rest, original, homeDir)
    }
    return null
  }

  return parsePathWithRange(inner, original, homeDir)
}

/**
 * Extracts local file references ONLY when the entire input consists of
 * structured references (`@[...]`, `[label](file://...)`, `file://...`, IDE URIs,
 * or raw POSIX paths separated by whitespace/newlines/commas).
 * Leaves ordinary prose untouched so text clips never lose narrative content.
 */
export function parseLocalPathReferences(rawText, homeDir = homedir()) {
  const trimmed = String(rawText || '').trim()
  if (!trimmed) return []

  const tokenRe = /@\[[^\]\r\n]+\]|\[[^\]\r\n]*\]\([^)\r\n]+\)/g
  const matches = [...trimmed.matchAll(tokenRe)]
  if (matches.length > 0) {
    let cursor = 0
    const refs = []
    let pure = true
    for (const m of matches) {
      const gap = trimmed.slice(cursor, m.index)
      if (/[^\s,;、`'"()（）]/.test(gap)) {
        pure = false
        break
      }
      const parsed = parseSingleLocalPathReference(m[0], homeDir)
      if (!parsed) {
        pure = false
        break
      }
      refs.push(parsed)
      cursor = m.index + m[0].length
    }
    if (pure && !/[^\s,;、`'"()（）]/.test(trimmed.slice(cursor)) && refs.length > 0) {
      return refs
    }
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (!lines.length) return []

  const lineRefs = []
  for (const line of lines) {
    const parsed = parseSingleLocalPathReference(line, homeDir)
    if (!parsed) return []
    lineRefs.push(parsed)
  }
  return lineRefs
}

function isSupportedDirectoryFile(filePath) {
  const ext = extname(filePath).toLowerCase()
  return (
    MARKDOWN_EXTS.has(ext) ||
    PLAIN_TEXT_EXTS.has(ext) ||
    HTML_EXTS.has(ext) ||
    DOCUMENT_EXTS.has(ext) ||
    IMAGE_EXTS.has(ext) ||
    Object.prototype.hasOwnProperty.call(CODE_LANG_BY_EXT, ext)
  )
}

async function expandDirectoryFiles(dirPath, limit) {
  const collected = []
  let truncated = false

  async function walk(current, depth) {
    if (collected.length >= limit) {
      truncated = true
      return
    }
    if (depth > 4) return
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (collected.length >= limit) {
        truncated = true
        return
      }
      if (entry.name.startsWith('.') || SKIPPED_DIR_NAMES.has(entry.name)) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full, depth + 1)
      } else if (entry.isFile() && isSupportedDirectoryFile(full)) {
        collected.push(full)
      }
    }
  }

  await walk(dirPath, 0)
  return { files: collected, truncated }
}

async function runPythonExtractor(filePath, maxChars) {
  try {
    const { stdout } = await execFileAsync(
      'python3',
      [EXTRACT_SCRIPT, filePath, String(Math.max(4000, maxChars))],
      { timeout: 22_000, maxBuffer: 8 * 1024 * 1024 },
    )
    return JSON.parse(String(stdout || '{}'))
  } catch (err) {
    return { ok: false, error: err?.message || '文档解析失败' }
  }
}

async function readImageDimensions(filePath) {
  if (process.platform !== 'darwin') return null
  try {
    const { stdout } = await execFileAsync(
      '/usr/bin/sips',
      ['-g', 'pixelWidth', '-g', 'pixelHeight', filePath],
      { timeout: 2500 },
    )
    const wm = /pixelWidth:\s*(\d+)/.exec(stdout)
    const hm = /pixelHeight:\s*(\d+)/.exec(stdout)
    if (wm && hm) {
      return { width: Number(wm[1]), height: Number(hm[1]) }
    }
  } catch {
    // Optional metadata only
  }
  return null
}

function inferCodeLanguage(fileName, ext) {
  if (fileName.toLowerCase() === 'dockerfile') return 'dockerfile'
  if (fileName.toLowerCase() === 'makefile') return 'makefile'
  return CODE_LANG_BY_EXT[ext] || ''
}

function classifyTextOrCode(fileName, ext) {
  if (MARKDOWN_EXTS.has(ext)) return 'markdown'
  if (HTML_EXTS.has(ext)) return 'html'
  if (PLAIN_TEXT_EXTS.has(ext)) return 'text'
  if (Object.prototype.hasOwnProperty.call(CODE_LANG_BY_EXT, ext) || ['dockerfile', 'makefile'].includes(fileName.toLowerCase())) {
    return 'code'
  }
  return ''
}

async function copyAttachmentSnapshot({ sourcePath, attachmentsDir, basketId, itemId, fileName, sizeBytes }) {
  if (sizeBytes > MAX_ATTACHMENT_COPY_BYTES) {
    return { storedPath: '', sha256: '', copied: false, skipReason: `文件超过 ${formatFileSize(MAX_ATTACHMENT_COPY_BYTES)}，保留原路径引用` }
  }
  const destDir = join(attachmentsDir, basketId)
  await mkdir(destDir, { recursive: true })
  const destName = `${itemId}-${safeFileName(fileName)}`
  const storedPath = join(destDir, destName)
  await copyFile(sourcePath, storedPath)
  const buf = await readFile(storedPath)
  const sha256 = createHash('sha256').update(buf).digest('hex')
  return { storedPath, sha256, copied: true, skipReason: '' }
}

async function buildClipItemFromLocalFile({
  filePath,
  lineStart = null,
  lineEnd = null,
  rawRef = '',
  attachmentsDir,
  basketId,
  maxClipChars,
  appName,
  bundleId,
  windowTitle,
  originalNameOverride = '',
  preCopiedStoredPath = '',
}) {
  const itemId = 'clip-' + randomUUID()
  const st = await stat(filePath)
  const sizeBytes = st.size
  const fileName = originalNameOverride || basename(filePath)
  const ext = extname(fileName).toLowerCase()
  const mimeType = mimeTypeForExt(ext)
  const hasLineRange = Number.isInteger(lineStart) && lineStart > 0

  // 1. Line-range slice (e.g. Antigravity `@[/path/file.swift:L72-L86]`)
  if (hasLineRange) {
    const rawBuf = await readFile(filePath)
    if (!looksBinaryBuffer(rawBuf)) {
      const fullText = rawBuf.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      const allLines = fullText.split('\n')
      const totalLines = allLines.length
      const start = Math.max(1, Math.min(lineStart, totalLines))
      const requestedEnd = Number.isInteger(lineEnd) && lineEnd >= start ? lineEnd : start
      const end = Math.max(start, Math.min(requestedEnd, totalLines))
      const sliceText = allLines.slice(start - 1, end).join('\n')
      const lineRange = end > start ? `L${start}-L${end}` : `L${start}`
      const lang = inferCodeLanguage(fileName, ext)
      const isMd = MARKDOWN_EXTS.has(ext)
      let markdown = isMd ? sliceText.trim() : dynamicFence(sliceText, lang)
      let truncated = false
      if (markdown.length > maxClipChars) {
        markdown = markdown.slice(0, maxClipChars).trimEnd()
        truncated = true
      }
      if (!markdown.trim()) {
        markdown = `> （${fileName} ${lineRange} 为空行）`
      }
      const features = [...new Set(['file', 'slice', ...detectMarkdownFeatures(markdown), ...(truncated ? ['truncated'] : [])])]
      return {
        id: itemId,
        markdown,
        plainText: sliceText.slice(0, maxClipChars),
        strategy: 'local-file-slice',
        features,
        source: {
          label: `${fileName} (${lineRange})`,
          appName: appName || '悬浮窗拖入',
          bundleId: bundleId || '',
          windowTitle: windowTitle || filePath,
          url: `file://${encodeURI(filePath)}#${lineRange}`,
          filePath,
          lineStart: start,
          lineEnd: end,
          rawRef: rawRef || `${filePath}:${lineRange}`,
        },
        attachment: {
          kind: isMd ? 'markdown-slice' : 'code-slice',
          fileName,
          ext: ext.replace(/^\./, ''),
          mimeType,
          sizeBytes,
          originalPath: filePath,
          storedPath: '',
          lineStart: start,
          lineEnd: end,
          lineRange,
          totalLines,
          language: lang,
          truncated,
        },
        note: '',
        createdAt: new Date().toISOString(),
      }
    }
  }

  // 2. Whole file drop: copy snapshot unless already saved in attachmentsDir
  let storedPath = preCopiedStoredPath
  let sha256 = ''
  let copySkipReason = ''
  if (storedPath) {
    try {
      const buf = await readFile(storedPath)
      sha256 = createHash('sha256').update(buf).digest('hex')
    } catch {
      sha256 = ''
    }
  } else {
    const snap = await copyAttachmentSnapshot({
      sourcePath: filePath,
      attachmentsDir,
      basketId,
      itemId,
      fileName,
      sizeBytes,
    })
    storedPath = snap.storedPath
    sha256 = snap.sha256
    copySkipReason = snap.skipReason
  }

  const effectiveReadPath = storedPath || filePath
  const textKind = classifyTextOrCode(fileName, ext)

  // 2a. Images
  if (IMAGE_EXTS.has(ext)) {
    const dims = await readImageDimensions(effectiveReadPath)
    const dimText = dims ? `${dims.width}×${dims.height}` : ''
    const summaryParts = [ext.replace(/^\./, '').toUpperCase(), dimText, formatFileSize(sizeBytes)].filter(Boolean)
    const markdown = `> 图片附件：**${fileName}**（${summaryParts.join(' · ')}）\n>\n> 原件路径：\`${storedPath || filePath}\``
    return {
      id: itemId,
      markdown,
      plainText: `${fileName} (${summaryParts.join(' · ')})`,
      strategy: 'local-image-file',
      features: ['file', 'image'],
      source: {
        label: fileName,
        appName: appName || '悬浮窗拖入',
        bundleId: bundleId || '',
        windowTitle: windowTitle || filePath,
        url: originalNameOverride ? '' : `file://${encodeURI(filePath)}`,
        filePath: originalNameOverride ? storedPath : filePath,
        rawRef: rawRef || filePath,
      },
      attachment: {
        kind: 'image',
        fileName,
        ext: ext.replace(/^\./, ''),
        mimeType,
        sizeBytes,
        sha256,
        width: dims?.width || null,
        height: dims?.height || null,
        originalPath: originalNameOverride ? '' : filePath,
        storedPath,
        truncated: false,
      },
      note: '',
      createdAt: new Date().toISOString(),
    }
  }

  // 2b. Text / Markdown / HTML / Code files
  if (textKind) {
    const buf = await readFile(effectiveReadPath)
    if (!looksBinaryBuffer(buf)) {
      let rawText = buf.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      let markdown = ''
      let truncated = false
      const budget = Math.max(2000, maxClipChars - 400)
      if (textKind === 'html') {
        markdown = htmlToMarkdown(rawText.slice(0, maxClipChars * 4))
        if (markdown.length > budget) {
          markdown = markdown.slice(0, budget).trimEnd()
          truncated = true
        }
      } else if (textKind === 'code') {
        if (rawText.length > budget) {
          rawText = rawText.slice(0, budget).trimEnd()
          truncated = true
        }
        markdown = dynamicFence(rawText, inferCodeLanguage(fileName, ext))
      } else {
        if (rawText.length > budget) {
          rawText = rawText.slice(0, budget).trimEnd()
          truncated = true
        }
        markdown = rawText.trim()
      }
      if (!markdown.trim()) {
        markdown = `> 文档 **${fileName}** 内容为空。`
      }
      if (truncated) {
        markdown += `\n\n> *（文档较长，此处预览前 ${formatFileSize(Buffer.byteLength(markdown, 'utf8'))}；完整原件已保存至 \`${storedPath || filePath}\`）*`
      }
      const features = [...new Set(['file', ...detectMarkdownFeatures(markdown), ...(truncated ? ['truncated'] : [])])]
      return {
        id: itemId,
        markdown,
        plainText: rawText.slice(0, maxClipChars),
        strategy: `local-${textKind}-file`,
        features,
        source: {
          label: fileName,
          appName: appName || '悬浮窗拖入',
          bundleId: bundleId || '',
          windowTitle: windowTitle || filePath,
          url: originalNameOverride ? '' : `file://${encodeURI(filePath)}`,
          filePath: originalNameOverride ? storedPath : filePath,
          rawRef: rawRef || filePath,
        },
        attachment: {
          kind: textKind,
          fileName,
          ext: ext.replace(/^\./, ''),
          mimeType,
          sizeBytes,
          sha256,
          originalPath: originalNameOverride ? '' : filePath,
          storedPath,
          truncated,
        },
        note: '',
        createdAt: new Date().toISOString(),
      }
    }
  }

  // 2c. Structured Documents (PDF, DOCX, PPTX, XLSX, DOC, RTF, ODT)
  if (DOCUMENT_EXTS.has(ext)) {
    const budget = Math.max(4000, Math.min(maxClipChars - 600, 60_000))
    const extracted = await runPythonExtractor(effectiveReadPath, budget)
    const pages = Number.isFinite(extracted?.pages) ? extracted.pages : null
    const docKind = extracted?.kind || ext.replace(/^\./, '')
    const truncated = Boolean(extracted?.truncated)
    const metaBadges = [
      ext.replace(/^\./, '').toUpperCase(),
      pages != null ? (ext === '.pptx' ? `${pages} 页幻灯片` : ext === '.xlsx' ? `${pages} 个工作表` : `${pages} 页`) : '',
      formatFileSize(sizeBytes),
    ].filter(Boolean)

    let markdown = String(extracted?.markdown || '').trim()
    if (!markdown) {
      markdown = `> 文档附件：**${fileName}**（${metaBadges.join(' · ')}）\n>\n> 未能自动提取文本层（可能为扫描件或受保护文档），原件已托管至 \`${storedPath || filePath}\`，可直接在剪藏对话中让 Agent 读取原件处理。`
    } else if (truncated) {
      markdown += `\n\n> *（文档共 ${metaBadges.join(' · ')}，已截取前段预览；完整原件位于 \`${storedPath || filePath}\`，可让 Agent 深度全文读取或按 source-to-markdown 完整转写）*`
    }
    if (copySkipReason) {
      markdown += `\n\n> *注：${copySkipReason}*`
    }

    const baseFeatures = ['file', ext === '.pdf' ? 'pdf' : 'doc', ...detectMarkdownFeatures(markdown)]
    if (truncated) baseFeatures.push('truncated')
    const features = [...new Set(baseFeatures)]

    return {
      id: itemId,
      markdown,
      plainText: markdown.slice(0, maxClipChars),
      strategy: `local-${docKind}-extract`,
      features,
      source: {
        label: fileName,
        appName: appName || '悬浮窗拖入',
        bundleId: bundleId || '',
        windowTitle: extracted?.title || windowTitle || filePath,
        url: originalNameOverride ? '' : `file://${encodeURI(filePath)}`,
        filePath: originalNameOverride ? storedPath : filePath,
        rawRef: rawRef || filePath,
      },
      attachment: {
        kind: docKind,
        fileName,
        ext: ext.replace(/^\./, ''),
        mimeType,
        sizeBytes,
        sha256,
        pages,
        extractMethod: extracted?.method || '',
        originalPath: originalNameOverride ? '' : filePath,
        storedPath,
        truncated,
      },
      note: '',
      createdAt: new Date().toISOString(),
    }
  }

  // 2d. Unknown / generic file (try UTF-8 fallback if small & non-binary, else attachment card)
  if (sizeBytes <= 512 * 1024) {
    try {
      const buf = await readFile(effectiveReadPath)
      if (!looksBinaryBuffer(buf)) {
        const text = buf.toString('utf8').replace(/\r\n/g, '\n').trim()
        if (text) {
          const truncated = text.length > maxClipChars - 400
          let md = truncated ? text.slice(0, maxClipChars - 400).trimEnd() : text
          if (truncated) {
            md += `\n\n> *（已截断预览；完整原件位于 \`${storedPath || filePath}\`）*`
          }
          return {
            id: itemId,
            markdown: md,
            plainText: text.slice(0, maxClipChars),
            strategy: 'local-text-fallback',
            features: [...new Set(['file', ...detectMarkdownFeatures(md), ...(truncated ? ['truncated'] : [])])],
            source: {
              label: fileName,
              appName: appName || '悬浮窗拖入',
              bundleId: bundleId || '',
              windowTitle: windowTitle || filePath,
              url: originalNameOverride ? '' : `file://${encodeURI(filePath)}`,
              filePath: originalNameOverride ? storedPath : filePath,
              rawRef: rawRef || filePath,
            },
            attachment: {
              kind: 'text',
              fileName,
              ext: ext.replace(/^\./, ''),
              mimeType,
              sizeBytes,
              sha256,
              originalPath: originalNameOverride ? '' : filePath,
              storedPath,
              truncated,
            },
            note: '',
            createdAt: new Date().toISOString(),
          }
        }
      }
    } catch {
      // Fall through to generic binary card
    }
  }

  const desc = [ext ? ext.replace(/^\./, '').toUpperCase() : 'FILE', formatFileSize(sizeBytes)].filter(Boolean).join(' · ')
  return {
    id: itemId,
    markdown: `> 文件附件：**${fileName}**（${desc}）\n>\n> 托管路径：\`${storedPath || filePath}\`${copySkipReason ? `\n>\n> *注：${copySkipReason}*` : ''}`,
    plainText: `${fileName} (${desc})`,
    strategy: 'local-binary-file',
    features: ['file'],
    source: {
      label: fileName,
      appName: appName || '悬浮窗拖入',
      bundleId: bundleId || '',
      windowTitle: windowTitle || filePath,
      url: originalNameOverride ? '' : `file://${encodeURI(filePath)}`,
      filePath: originalNameOverride ? storedPath : filePath,
      rawRef: rawRef || filePath,
    },
    attachment: {
      kind: 'binary',
      fileName,
      ext: ext.replace(/^\./, ''),
      mimeType,
      sizeBytes,
      sha256,
      originalPath: originalNameOverride ? '' : filePath,
      storedPath,
      truncated: false,
    },
    note: '',
    createdAt: new Date().toISOString(),
  }
}

export async function ingestLocalFileRefs({
  files = [],
  attachmentsDir,
  basketId,
  maxClipChars = 120_000,
  appName = '悬浮窗拖入',
  bundleId = '',
  windowTitle = '',
  homeDir = homedir(),
}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw Error('没有可收集的文档路径')
  }

  const expanded = []
  const warnings = []
  let skippedCount = 0

  for (const entry of files) {
    if (expanded.length >= MAX_FILES_PER_DROP) {
      warnings.push(`单次最多收集 ${MAX_FILES_PER_DROP} 份文档，其余已跳过`)
      skippedCount += 1
      continue
    }

    let ref = null
    if (typeof entry === 'string') {
      ref = parseSingleLocalPathReference(entry, homeDir)
    } else if (entry && typeof entry === 'object' && typeof entry.path === 'string') {
      const normalized = normalizePosixPath(entry.path, homeDir)
      if (normalized) {
        ref = {
          path: normalized,
          lineStart: Number.isInteger(entry.lineStart) && entry.lineStart > 0 ? entry.lineStart : null,
          lineEnd: Number.isInteger(entry.lineEnd) && entry.lineEnd > 0 ? entry.lineEnd : null,
          rawRef: typeof entry.rawRef === 'string' ? entry.rawRef : entry.path,
        }
      }
    }

    if (!ref || !ref.path) {
      skippedCount += 1
      warnings.push('跳过无效路径')
      continue
    }

    let st
    try {
      st = await stat(ref.path)
    } catch {
      skippedCount += 1
      warnings.push(`找不到文件：${basename(ref.path) || ref.path}`)
      continue
    }

    if (st.isDirectory()) {
      const remain = MAX_FILES_PER_DROP - expanded.length
      const dirRes = await expandDirectoryFiles(ref.path, remain)
      if (dirRes.files.length === 0) {
        skippedCount += 1
        warnings.push(`目录「${basename(ref.path)}」内未找到支持的文档`)
        continue
      }
      for (const f of dirRes.files) {
        expanded.push({ path: f, lineStart: null, lineEnd: null, rawRef: f })
      }
      if (dirRes.truncated) {
        warnings.push(`目录「${basename(ref.path)}」仅收录前 ${dirRes.files.length} 份文档`)
      }
    } else if (st.isFile()) {
      expanded.push(ref)
    } else {
      skippedCount += 1
      warnings.push(`不支持的特殊文件：${basename(ref.path)}`)
    }
  }

  if (expanded.length === 0) {
    throw Error(warnings[0] || '未找到可收集的本地文档')
  }

  const items = []
  for (const ref of expanded) {
    try {
      const item = await buildClipItemFromLocalFile({
        filePath: ref.path,
        lineStart: ref.lineStart,
        lineEnd: ref.lineEnd,
        rawRef: ref.rawRef,
        attachmentsDir,
        basketId,
        maxClipChars,
        appName,
        bundleId,
        windowTitle,
      })
      items.push(item)
    } catch (err) {
      skippedCount += 1
      warnings.push(`${basename(ref.path)} 解析失败：${err?.message || '读取错误'}`)
    }
  }

  if (items.length === 0) {
    throw Error(warnings[0] || '文档读取失败')
  }

  return { items, warnings, skippedCount }
}

export async function ingestUploadedFiles({
  files = [],
  attachmentsDir,
  basketId,
  maxClipChars = 120_000,
  appName = '网页拖入文档',
}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw Error('没有可上传的文档')
  }
  const destDir = join(attachmentsDir, basketId)
  await mkdir(destDir, { recursive: true })

  const items = []
  const warnings = []
  let skippedCount = 0

  for (const entry of files.slice(0, MAX_FILES_PER_DROP)) {
    const rawName = String(entry?.name || 'document').trim()
    const b64 = String(entry?.contentBase64 || '').trim()
    if (!b64) {
      skippedCount += 1
      continue
    }
    const buf = Buffer.from(b64, 'base64')
    if (buf.length > MAX_BROWSER_UPLOAD_BYTES) {
      skippedCount += 1
      warnings.push(`${rawName} 超过网页上传上限（${formatFileSize(MAX_BROWSER_UPLOAD_BYTES)}），请直接拖到桌面悬浮栏`)
      continue
    }
    const safeName = safeFileName(rawName)
    const storedPath = join(destDir, `upload-${randomUUID().slice(0, 8)}-${safeName}`)
    await writeFile(storedPath, buf, { mode: 0o600 })
    try {
      const item = await buildClipItemFromLocalFile({
        filePath: storedPath,
        attachmentsDir,
        basketId,
        maxClipChars,
        appName,
        bundleId: '',
        windowTitle: rawName,
        originalNameOverride: rawName,
        preCopiedStoredPath: storedPath,
      })
      items.push(item)
    } catch (err) {
      skippedCount += 1
      warnings.push(`${rawName} 解析失败：${err?.message || '读取错误'}`)
    }
  }

  if (files.length > MAX_FILES_PER_DROP) {
    warnings.push(`单次最多上传 ${MAX_FILES_PER_DROP} 份文档，其余已跳过`)
    skippedCount += files.length - MAX_FILES_PER_DROP
  }

  if (items.length === 0) {
    throw Error(warnings[0] || '未能解析上传的文档')
  }

  return { items, warnings, skippedCount }
}
