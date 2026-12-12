/**
 * Web Upstream Companion Service — Powers the Siling Chrome Extension's full-web radar:
 * - `lookup`: Fast local Library / Notes / Journal / Queue / Survey lookup ("过去的自己主动提醒")
 * - `clip`: High-fidelity webpage HTML/Markdown/selection capture into `随手剪藏`
 * - `quickChat`: Send webpage content directly to native macOS `Siling.app` Quick Chat (with Web fallback)
 * - `ingestPaper`: One-click arXiv / OpenReview / ACL / PDF download, ingest, parse & add to `待读清单`
 * - `openWorkspace`: Focus native `Siling.app` directly on a Library paper/note/clip deep link
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hash as catalogHash, identity as paperIdentity } from '../library/paper-catalog.mjs'
import { queueCommand } from '../library/queue.mjs'

const PAPER_SCRIPT = fileURLToPath(new URL('../library/survey_paper.py', import.meta.url))
const ARXIV_ID_RE = /(?:^|\b)(?:arxiv:)?((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v\d+)?)(?:\b|$)/i
const GITHUB_RESERVED_OWNERS = new Set([
  'settings',
  'notifications',
  'explore',
  'topics',
  'trending',
  'collections',
  'sponsors',
  'marketplace',
  'issues',
  'pulls',
  'codespaces',
  'orgs',
  'organizations',
  'login',
  'signup',
  'join',
  'search',
  'features',
  'pricing',
  'about',
  'enterprise',
  'security',
  'new',
])
const STAGE_TTL_MS = 5 * 60_000
const MAX_STAGED_CONTEXTS = 24

function stripArxivVersion(raw = '') {
  return String(raw || '').trim().replace(/^arxiv:/i, '').replace(/v\d+$/i, '').toLowerCase()
}

export function extractArxivIdFromUrlOrText(...values) {
  for (const raw of values) {
    const text = String(raw || '').trim()
    if (!text) continue
    const direct = /^(?:arxiv:)?((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v\d+)?)$/i.exec(text)
    if (direct?.[1]) return direct[1]
    try {
      const parsed = new URL(text)
      const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
      const path = decodeURIComponent(parsed.pathname)
      if (['arxiv.org', 'alphaxiv.org', 'ar5iv.labs.arxiv.org', 'export.arxiv.org'].includes(host)) {
        const m = /^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?\/?$/i.exec(path)
        if (m?.[1] && ARXIV_ID_RE.test(m[1])) return m[1]
      }
      if (host === 'huggingface.co') {
        const m = /^\/papers\/([^/]+)\/?$/i.exec(path)
        if (m?.[1] && ARXIV_ID_RE.test(m[1])) return m[1]
      }
    } catch {
      // Ignore non-URL strings
    }
  }
  return ''
}

export function extractGitHubRepo(rawUrl = '') {
  try {
    const parsed = new URL(String(rawUrl || '').trim())
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
    if (host !== 'github.com') return ''
    const parts = parsed.pathname.split('/').filter(Boolean)
    if (parts.length < 2) return ''
    const owner = parts[0]
    const repo = parts[1].replace(/\.git$/i, '')
    if (!owner || !repo) return ''
    if (GITHUB_RESERVED_OWNERS.has(owner.toLowerCase())) return ''
    return `${owner}/${repo}`
  } catch {
    return ''
  }
}

export function canonicalizeWebUrl(rawUrl = '') {
  try {
    const parsed = new URL(String(rawUrl || '').trim())
    if (!['http:', 'https:'].includes(parsed.protocol)) return ''
    parsed.hash = ''
    // Strip common tracking params only
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(?:utm_|fbclid$|gclid$|spm$|ref$)/i.test(key)) {
        parsed.searchParams.delete(key)
      }
    }
    return parsed.href.replace(/\/$/, '')
  } catch {
    return ''
  }
}

export function parseWebTarget({ url = '', pdfUrl = '', arxivId = '', doi = '', title = '' } = {}) {
  const cleanUrl = canonicalizeWebUrl(url)
  const rawArxiv = extractArxivIdFromUrlOrText(arxivId, cleanUrl, pdfUrl)
  const baseArxivId = rawArxiv ? stripArxivVersion(rawArxiv) : ''
  const cleanDoi = String(doi || '')
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:/i, '')
    .toLowerCase()
  const githubRepo = extractGitHubRepo(cleanUrl)

  let host = ''
  let pathname = ''
  try {
    const parsed = new URL(cleanUrl)
    host = parsed.hostname.toLowerCase().replace(/^www\./, '')
    pathname = parsed.pathname.toLowerCase()
  } catch {
    // ignore
  }

  const isAcademicPaperHost =
    Boolean(baseArxivId) ||
    host === 'openreview.net' ||
    host === 'aclanthology.org' ||
    host === 'proceedings.neurips.cc' ||
    host === 'proceedings.mlr.press' ||
    host === 'openaccess.thecvf.com' ||
    host === 'dl.acm.org' ||
    host === 'ieeexplore.ieee.org' ||
    Boolean(pdfUrl && String(pdfUrl).trim()) ||
    pathname.endsWith('.pdf')

  const kind = isAcademicPaperHost ? 'paper' : githubRepo ? 'repo' : 'web'
  return {
    kind,
    url: cleanUrl,
    host,
    title: String(title || '').trim(),
    arxivId: rawArxiv,
    baseArxivId,
    paperId: baseArxivId ? `arxiv:${baseArxivId}` : '',
    doi: cleanDoi,
    pdfUrl: String(pdfUrl || '').trim(),
    githubRepo,
    githubRepoLower: githubRepo.toLowerCase(),
    canonicalRepoUrl: githubRepo ? `https://github.com/${githubRepo}` : '',
    canIngestPaper: Boolean(isAcademicPaperHost && (cleanUrl || pdfUrl || rawArxiv)),
  }
}

export function formatRelativeAgeZh(isoOrMs, nowMs = Date.now()) {
  if (!isoOrMs) return ''
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs))
  if (!Number.isFinite(ts) || ts <= 0) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000))
  if (diffSec < 3600) return '刚刚'
  const hours = Math.floor(diffSec / 3600)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days === 1) return '昨天'
  if (days < 14) return `${days} 天前`
  const weeks = Math.floor(days / 7)
  if (weeks < 8) return `${weeks} 周前`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months} 个月前`
  return `${Math.floor(months / 12)} 年前`
}

function runSurveyPaperDownload(root, payload) {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      'python3',
      [PAPER_SCRIPT, root],
      { maxBuffer: 8 * 1024 * 1024, timeout: 180_000 },
      (error, out, errOut) => {
        try {
          if (!out && error) throw new Error(errOut?.trim() || error.message)
          const parsed = JSON.parse(out)
          if (parsed.error || error) throw new Error(parsed.error || errOut?.trim() || error.message)
          resolvePromise(parsed.data)
        } catch (err) {
          reject(err)
        }
      },
    )
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(payload))
  })
}

async function readRecorderBridgeInfo(libraryRoot, killImpl = (pid, sig) => process.kill(pid, sig)) {
  if (process.platform !== 'darwin') return null
  const bridgeFile = join(libraryRoot, 'data/runtime/meetings/recorder-bridge.json')
  try {
    const info = JSON.parse(await readFile(bridgeFile, 'utf8'))
    if (!info?.port || !info?.token) return null
    if (info.pid) {
      try {
        killImpl(Number(info.pid), 0)
      } catch (err) {
        if (err?.code !== 'EPERM') return null
      }
    }
    return info
  } catch {
    return null
  }
}

async function postDesktopAssistantAction({
  libraryRoot,
  action,
  payload = {},
  fetchImpl = globalThis.fetch,
  killImpl,
  timeoutMs = 2400,
}) {
  const info = await readRecorderBridgeInfo(libraryRoot, killImpl)
  if (!info) return { delivered: false, reason: 'offline' }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  timer.unref?.()
  try {
    const res = await fetchImpl(`http://127.0.0.1:${info.port}/assistant/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Recorder-Token': info.token,
      },
      body: JSON.stringify({ action, ...payload }),
      signal: ctrl.signal,
    })
    const data = await res.json().catch(() => ({}))
    return { delivered: res.ok, status: res.status, data }
  } catch {
    return { delivered: false, reason: 'unreachable' }
  } finally {
    clearTimeout(timer)
  }
}

async function fetchLibraryApiPaperStatus(apiBase, paperId, fetchImpl = globalThis.fetch) {
  if (!apiBase || !paperId) return null
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 700)
  timer.unref?.()
  try {
    const res = await fetchImpl(`${String(apiBase).replace(/\/+$/, '')}/api/papers/${encodeURIComponent(paperId)}`, {
      signal: ctrl.signal,
    })
    if (!res.ok) return null
    const body = await res.json().catch(() => null)
    const data = body?.data || body
    if (!data || typeof data !== 'object') return null
    const rawMarkers = Array.isArray(data.active_markers)
      ? data.active_markers
      : Array.isArray(data.markers)
        ? data.markers
        : []
    const markers = rawMarkers
      .map((m) => (typeof m === 'string' ? m : m?.event_type || m?.event || ''))
      .filter(Boolean)
    return {
      paperId: data.paper_id || paperId,
      title: data.title || '',
      markers: [...new Set(markers)],
      hasDocument: Boolean(data.has_document || data.document?.markdown_path || data.parsed),
      updatedAt: data.updated_at || data.created_at || '',
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function normalizeMatchNeedleSet(target) {
  const needles = new Set()
  if (target.baseArxivId) {
    needles.add(target.baseArxivId)
    needles.add(`arxiv:${target.baseArxivId}`)
  }
  if (target.doi) {
    needles.add(target.doi)
    needles.add(`doi:${target.doi}`)
  }
  if (target.githubRepoLower) {
    needles.add(target.githubRepoLower)
    needles.add(`github.com/${target.githubRepoLower}`)
  }
  if (target.url) {
    needles.add(target.url.toLowerCase())
    const id = paperIdentity(target.url)
    if (id) needles.add(id.toLowerCase())
  }
  return [...needles].filter(Boolean)
}

function textMatchesNeedles(haystack, needles) {
  const lower = String(haystack || '').toLowerCase()
  if (!lower) return false
  return needles.some((n) => n.length >= 6 && lower.includes(n))
}

function buildSummaryBadge(matches, markers = []) {
  if (!matches.length) return ''
  const markerLabels = []
  if (markers.includes('starred')) markerLabels.push('已星标')
  else if (markers.includes('liked')) markerLabels.push('已赞')
  else if (markers.includes('saved')) markerLabels.push('已收藏')

  const paperMatch = matches.find((m) => m.type === 'paper')
  const noteCount = matches.filter((m) => m.type === 'note' || m.type === 'journal').length
  const surveyCount = matches.filter((m) => m.type === 'survey').length

  const parts = []
  if (paperMatch) {
    parts.push(paperMatch.status || '馆藏已有')
    if (paperMatch.relativeAge) parts.push(paperMatch.relativeAge)
  } else if (noteCount > 0) {
    parts.push(`${noteCount} 篇笔记提及`)
  } else if (surveyCount > 0) {
    parts.push(`${surveyCount} 份调研提及`)
  } else {
    parts.push(matches[0].status || '库内已有记录')
  }
  if (markerLabels.length) parts.push(markerLabels[0])
  return parts.filter(Boolean).slice(0, 3).join(' · ')
}

export function createWebUpstreamService({
  papers,
  hub = null,
  ensureResearch,
  ensureClip,
  ensureNotes,
  ensureEmbodied,
  ensureSurvey,
  ensureQueue,
  fetchImpl = globalThis.fetch,
  downloadPaperImpl = runSurveyPaperDownload,
  queueCommandImpl = queueCommand,
  desktopActionImpl = postDesktopAssistantAction,
} = {}) {
  const root = resolve(papers.root)
  const stagedContexts = new Map()

  function pruneStagedContexts(nowMs = Date.now()) {
    for (const [id, entry] of stagedContexts.entries()) {
      if (nowMs - entry.createdAt > STAGE_TTL_MS) {
        stagedContexts.delete(id)
      }
    }
    while (stagedContexts.size > MAX_STAGED_CONTEXTS) {
      const oldest = stagedContexts.keys().next().value
      if (!oldest) break
      stagedContexts.delete(oldest)
    }
  }

  function stageQuickChatContext(payload) {
    pruneStagedContexts()
    const id = randomUUID()
    stagedContexts.set(id, { payload, createdAt: Date.now() })
    return id
  }

  function consumeStagedQuickChatContext(id) {
    pruneStagedContexts()
    const key = String(id || '').trim()
    if (!key || !stagedContexts.has(key)) return null
    const entry = stagedContexts.get(key)
    stagedContexts.delete(key)
    return entry?.payload || null
  }

  async function lookup(rawPayload = {}) {
    const target = parseWebTarget(rawPayload)
    if (!target.url && !target.baseArxivId && !target.doi) {
      return {
        ok: true,
        matched: false,
        kind: 'web',
        target,
        summaryBadge: '',
        matches: [],
        canIngestPaper: false,
      }
    }

    const needles = normalizeMatchNeedleSet(target)
    const targetIdentity =
      target.paperId || (target.doi ? `doi:${target.doi}` : paperIdentity(target.url))
    const matches = []
    let activeMarkers = []

    // 1. Check PaperCatalog (archive reading notes + managed research notes + reading queue + local PDFs)
    let matchedCatalogItem = null
    try {
      const researchWork = typeof ensureResearch === 'function' ? await ensureResearch() : null
      const catalog = researchWork?.catalog
      if (catalog && typeof catalog.refresh === 'function') {
        await catalog.refresh(false)
        for (const item of catalog.items.values()) {
          const itemIds = new Set(
            [
              paperIdentity(item.paperId),
              paperIdentity(item.key),
              ...(Array.isArray(item.urls) ? item.urls.map(paperIdentity) : []),
            ]
              .filter(Boolean)
              .map((s) => s.toLowerCase()),
          )
          const idHit = Boolean(targetIdentity && itemIds.has(targetIdentity.toLowerCase()))
          const repoOrUrlHit =
            !idHit &&
            needles.length > 0 &&
            (textMatchesNeedles((item.urls || []).join(' '), needles) ||
              (target.githubRepoLower &&
                textMatchesNeedles(`${item.title || ''} ${(item.tags || []).join(' ')}`, [target.githubRepoLower])))

          if (idHit || repoOrUrlHit) {
            matchedCatalogItem = item
            break
          }
        }
      }
    } catch {
      // Non-fatal: continue with other sources
    }

    // 2. Best-effort check against Library HTTP API for markers (starred/liked/saved) & SQLite paper record
    let apiStatus = null
    if (target.paperId && papers.api) {
      apiStatus = await fetchLibraryApiPaperStatus(papers.api, target.paperId, fetchImpl)
      if (apiStatus?.markers?.length) {
        activeMarkers = apiStatus.markers
      }
    }

    if (matchedCatalogItem) {
      const noteCount = (matchedCatalogItem.archive?.length || 0) + (matchedCatalogItem.managed?.length || 0)
      const inQueue = (matchedCatalogItem.queue?.length || 0) > 0
      const queueDone = inQueue && matchedCatalogItem.queue.every((q) => q.done)
      const latestArchive = matchedCatalogItem.archive?.[0]
      const latestManaged = matchedCatalogItem.managed?.[0]
      const updatedAt =
        latestManaged?.updated_at ||
        latestArchive?.date ||
        latestArchive?.updated ||
        apiStatus?.updatedAt ||
        ''
      const excerpt =
        latestManaged?.preview?.summary ||
        latestArchive?.highlights?.first ||
        latestArchive?.summary ||
        ''
      const status =
        noteCount > 0
          ? `馆藏已有 · ${noteCount} 篇笔记`
          : queueDone
            ? '已读论文'
            : inQueue
              ? '已在待读清单'
              : '馆藏已收录'
      const openTab = noteCount > 0 ? '笔记' : '速览'
      matches.push({
        type: 'paper',
        id: matchedCatalogItem.id,
        paperId: matchedCatalogItem.paperId || target.paperId || '',
        title: matchedCatalogItem.title || target.title || target.arxivId,
        status,
        noteCount,
        inQueue,
        markers: activeMarkers,
        updatedAt,
        relativeAge: formatRelativeAgeZh(updatedAt),
        excerpt: String(excerpt || '').slice(0, 220),
        tags: (matchedCatalogItem.tags || []).slice(0, 6),
        openHash: `#workspace=library&paper=${encodeURIComponent(matchedCatalogItem.id)}&tab=${encodeURIComponent(openTab)}`,
      })
    } else if (apiStatus) {
      matches.push({
        type: 'paper',
        id: catalogHash(apiStatus.paperId),
        paperId: apiStatus.paperId,
        title: apiStatus.title || target.title || target.arxivId,
        status: apiStatus.hasDocument ? '已入库并解析' : '已入库',
        noteCount: 0,
        inQueue: false,
        markers: activeMarkers,
        updatedAt: apiStatus.updatedAt || '',
        relativeAge: formatRelativeAgeZh(apiStatus.updatedAt),
        excerpt: '',
        tags: [],
        openHash: `#workspace=library&paper=${encodeURIComponent(catalogHash(apiStatus.paperId))}`,
      })
    }

    // 3. Scan 普通笔记 & 具身学习日志 for URL / arXiv ID / GitHub repo mentions
    const noteSpaces = [
      { type: 'note', section: 'notes', label: '普通笔记', ensure: ensureNotes },
      { type: 'journal', section: 'journal', label: '具身日志', ensure: ensureEmbodied },
    ]
    for (const sp of noteSpaces) {
      if (typeof sp.ensure !== 'function' || needles.length === 0) continue
      try {
        const mod = await sp.ensure()
        const svc = mod?.journal
        if (!svc || typeof svc.list !== 'function') continue
        const listed = await svc.list({})
        const items = Array.isArray(listed?.items) ? listed.items : []
        for (const doc of items) {
          const blob = [
            doc.title,
            doc.id,
            doc.summary,
            doc.source_url,
            doc.sourceUrl,
            ...(Array.isArray(doc.tags) ? doc.tags : []),
            ...(Array.isArray(doc.keywords) ? doc.keywords : []),
            ...(Array.isArray(doc.entities) ? doc.entities : []),
            ...(Array.isArray(doc.urls) ? doc.urls : []),
          ]
            .filter(Boolean)
            .join(' ')
          if (!textMatchesNeedles(blob, needles)) continue
          const updatedAt = doc.updated || doc.updatedAt || doc.mtime || ''
          matches.push({
            type: sp.type,
            id: doc.id,
            title: doc.title || basename(String(doc.id || ''), '.md'),
            status: `${sp.label}提及`,
            updatedAt,
            relativeAge: formatRelativeAgeZh(updatedAt),
            excerpt: String(doc.summary || '').slice(0, 180),
            tags: (Array.isArray(doc.tags) ? doc.tags : []).slice(0, 5),
            openHash: `#workspace=library&section=${sp.section}&doc=${encodeURIComponent(doc.id)}`,
          })
          if (matches.length >= 6) break
        }
      } catch {
        // Non-fatal
      }
    }

    // 4. Check 深度调研 surveys referencing this paper/repo
    if (typeof ensureSurvey === 'function' && needles.length > 0 && matches.length < 8) {
      try {
        const surveyMod = await ensureSurvey()
        const surveys = await surveyMod?.store?.list?.()
        if (Array.isArray(surveys)) {
          for (const sv of surveys.slice(0, 30)) {
            const papersList = Array.isArray(sv.papers) ? sv.papers : []
            const hit = papersList.some((p) =>
              textMatchesNeedles(`${p.url || ''} ${p.pdfUrl || ''} ${p.arxivId || ''} ${p.title || ''}`, needles),
            )
            if (!hit) continue
            matches.push({
              type: 'survey',
              id: sv.id,
              title: sv.title || sv.topic || '深度调研',
              status: '深度调研收录',
              updatedAt: sv.updatedAt || sv.createdAt || '',
              relativeAge: formatRelativeAgeZh(sv.updatedAt || sv.createdAt),
              excerpt: String(sv.focus || sv.summary || '').slice(0, 160),
              tags: [],
              openHash: `#workspace=library&section=survey`,
            })
            if (matches.length >= 8) break
          }
        }
      } catch {
        // Non-fatal
      }
    }

    const matched = matches.length > 0
    return {
      ok: true,
      matched,
      kind: target.kind,
      arxivId: target.arxivId,
      githubRepo: target.githubRepo,
      canIngestPaper: target.canIngestPaper,
      alreadyInLibrary: Boolean(matchedCatalogItem || apiStatus),
      summaryBadge: buildSummaryBadge(matches, activeMarkers),
      matches,
    }
  }

  async function clip(payload = {}) {
    if (typeof ensureClip !== 'function') {
      throw new Error('随手剪藏模块不可用')
    }
    const mod = await ensureClip()
    const html = String(payload.html || '').slice(0, 480_000)
    const text = String(payload.text || '').slice(0, 180_000)
    const url = canonicalizeWebUrl(payload.url || '')
    const title = String(payload.title || payload.windowTitle || '').trim().slice(0, 240)
    let host = ''
    try {
      host = url ? new URL(url).hostname.replace(/^www\./, '') : ''
    } catch {
      host = ''
    }
    const appName = String(payload.appName || (host ? `Chrome · ${host}` : 'Chrome 伴随')).slice(0, 120)
    if (!html.trim() && !text.trim()) {
      throw new Error('当前网页没有可剪藏的正文或选区内容')
    }

    const added = await mod.store.add({
      html,
      text,
      url,
      appName,
      windowTitle: title,
      note: String(payload.note || '').slice(0, 2000),
      force: true,
    })
    hub?.notifyWorkspaceUpdated?.({ workspace: 'library', module: 'clip', action: 'web.clip', entityId: added.basketId })

    let desktopFocused = false
    if (payload.openWorkspace) {
      mod.store.requestFocus?.()
      const res = await desktopActionImpl({
        libraryRoot: root,
        action: 'openWorkspace',
        payload: { hash: '#workspace=library&section=clip' },
        fetchImpl,
      })
      desktopFocused = Boolean(res?.delivered)
    }

    return {
      ok: true,
      basketId: added.basketId,
      count: added.count,
      label: added.label,
      strategy: added.strategy,
      features: added.features || [],
      desktopFocused,
      openHash: '#workspace=library&section=clip',
    }
  }

  async function quickChat(payload = {}) {
    const html = String(payload.html || '').slice(0, 360_000)
    const text = String(payload.text || '').slice(0, 120_000)
    const pageUrl = canonicalizeWebUrl(payload.url || payload.pageUrl || '')
    const title = String(payload.title || payload.windowTitle || '').trim().slice(0, 240)
    let host = ''
    try {
      host = pageUrl ? new URL(pageUrl).hostname.replace(/^www\./, '') : ''
    } catch {
      host = ''
    }
    const sourceApp = String(payload.sourceApp || (host ? `Chrome · ${host}` : 'Chrome 伴随')).slice(0, 120)
    const attach = Boolean(html.trim() || text.trim() || payload.attach)

    const contextPayload = {
      attach,
      contextKind: 'webpage',
      html,
      text,
      pageUrl,
      windowTitle: title,
      sourceApp,
      bundleId: 'com.google.Chrome',
    }

    // Prefer opening the native macOS floating Quick Chat window directly above Chrome
    const desktopRes = await desktopActionImpl({
      libraryRoot: root,
      action: 'openQuickChat',
      payload: contextPayload,
      fetchImpl,
    })
    if (desktopRes?.delivered) {
      return {
        ok: true,
        mode: 'native',
        attached: attach,
      }
    }

    // Fallback when Siling.app is not running: stage context for browser Quick Chat view
    const stageId = stageQuickChatContext(contextPayload)
    return {
      ok: true,
      mode: 'web',
      attached: attach,
      stageId,
      openQuery: `?view=quick-chat&stage=${encodeURIComponent(stageId)}`,
    }
  }

  async function ingestPaper(payload = {}) {
    const target = parseWebTarget(payload)
    if (!target.url && !target.pdfUrl && !target.arxivId) {
      throw new Error('缺少论文链接或 arXiv ID')
    }

    const processDoc = payload.process !== false
    const addToQueue = payload.addToQueue !== false
    const fallbackQueue = payload.fallbackQueueOnDownloadError !== false

    let downloaded = null
    let downloadWarning = ''
    try {
      downloaded = await downloadPaperImpl(root, {
        op: 'download',
        url: target.url,
        pdfUrl: target.pdfUrl,
        arxivId: target.arxivId,
        doi: target.doi,
        title: target.title,
        authors: payload.authors || [],
        abstract: payload.abstract || '',
        process: processDoc,
      })
    } catch (err) {
      if (!fallbackQueue) throw err
      downloadWarning = err?.message || String(err)
    }

    let queueResult = null
    let queueError = ''
    const resolvedTitle = downloaded?.title || target.title || target.arxivId || target.url
    const resolvedUrl = downloaded?.url || target.url || target.pdfUrl
    if (addToQueue) {
      try {
        const files = downloaded?.pdfPath
          ? [{ path: downloaded.pdfPath, name: basename(downloaded.pdfPath) }]
          : []
        queueResult = await queueCommandImpl(root, {
          op: 'add',
          title: resolvedTitle,
          url: resolvedUrl,
          files,
        })
      } catch (err) {
        queueError = err?.message || String(err)
      }
    }

    // Invalidate PaperCatalog so the newly ingested paper shows up immediately
    let catalogId = ''
    try {
      const researchWork = typeof ensureResearch === 'function' ? await ensureResearch() : null
      if (researchWork?.catalog) {
        researchWork.catalog.invalidate?.()
        await researchWork.catalog.refresh(true)
        const lookupId = paperIdentity(downloaded?.paperId || target.paperId || resolvedUrl)
        for (const item of researchWork.catalog.items.values()) {
          const ids = [
            paperIdentity(item.paperId),
            paperIdentity(item.key),
            ...(item.urls || []).map(paperIdentity),
          ].filter(Boolean)
          if (lookupId && ids.includes(lookupId)) {
            catalogId = item.id
            break
          }
        }
      }
    } catch {
      // Ignore refresh error
    }

    if (!catalogId && (downloaded?.paperId || target.paperId)) {
      catalogId = catalogHash(downloaded?.paperId || target.paperId)
    }

    hub?.notifyWorkspaceUpdated?.({
      workspace: 'library',
      module: 'catalog',
      action: 'web.ingestPaper',
      entityId: catalogId || downloaded?.paperId || '',
    })
    if (queueResult) {
      hub?.notifyWorkspaceUpdated?.({
        workspace: 'library',
        module: 'queue',
        action: 'queue.add',
        entityId: queueResult.id || resolvedTitle,
      })
    }

    return {
      ok: Boolean(downloaded || queueResult),
      paperId: downloaded?.paperId || target.paperId || '',
      catalogId,
      title: resolvedTitle,
      url: resolvedUrl,
      downloaded: Boolean(downloaded),
      ingested: Boolean(downloaded?.ingested),
      processed: Boolean(downloaded?.processed),
      reused: Boolean(downloaded?.reused),
      pageCount: downloaded?.pageCount ?? null,
      queued: Boolean(queueResult),
      queueId: queueResult?.id || '',
      warning: [downloadWarning, downloaded?.ingestError, downloaded?.processError, queueError]
        .filter(Boolean)
        .join('；'),
      openHash: catalogId
        ? `#workspace=library&paper=${encodeURIComponent(catalogId)}&tab=${encodeURIComponent(downloaded ? 'PDF' : '速览')}`
        : '#workspace=library',
    }
  }

  async function openWorkspace(payload = {}) {
    const hash = String(payload.hash || '#workspace=library').trim() || '#workspace=library'
    const res = await desktopActionImpl({
      libraryRoot: root,
      action: 'openWorkspace',
      payload: { hash },
      fetchImpl,
    })
    return {
      ok: true,
      mode: res?.delivered ? 'native' : 'web',
      hash,
    }
  }

  return {
    lookup,
    clip,
    quickChat,
    ingestPaper,
    openWorkspace,
    stageQuickChatContext,
    consumeStagedQuickChatContext,
  }
}
