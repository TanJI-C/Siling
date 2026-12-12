/**
 * Siling Web Upstream Extractor (v0.5.0)
 *
 * Extracts clean selection HTML/text, main article content, canonical URL,
 * and structured academic paper / GitHub metadata from any http(s) webpage
 * without accessing cookies or private APIs.
 */

;(function installSilingWebExtractor() {
  if (window.__SILING_WEB_EXTRACTOR_VERSION__ === '0.5.0') return
  window.__SILING_WEB_EXTRACTOR_VERSION__ = '0.5.0'

  const MAX_HTML_CHARS = 320_000
  const MAX_TEXT_CHARS = 120_000
  const ARXIV_ID_RE = /^((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v\d+)?)$/i
  const NOISE_SELECTORS = [
    'script',
    'style',
    'noscript',
    'svg',
    'iframe',
    'canvas',
    'template',
    'nav',
    'footer',
    'aside',
    '[role="navigation"]',
    '[role="banner"]',
    '[role="contentinfo"]',
    '[aria-hidden="true"]',
    '.siling-web-radar-host',
    '.advertisement',
    '.ad-container',
    '.cookie-banner',
    '.sidebar',
  ]

  function metaContent(nameOrProp) {
    const el =
      document.querySelector(`meta[name="${nameOrProp}"]`) ||
      document.querySelector(`meta[property="${nameOrProp}"]`)
    return el ? String(el.getAttribute('content') || '').trim() : ''
  }

  function metaList(name) {
    return [...document.querySelectorAll(`meta[name="${name}"]`)]
      .map((el) => String(el.getAttribute('content') || '').trim())
      .filter(Boolean)
  }

  function extractArxivId(urlStr) {
    try {
      const u = new URL(urlStr)
      const host = u.hostname.toLowerCase().replace(/^www\./, '')
      const path = decodeURIComponent(u.pathname)
      if (['arxiv.org', 'alphaxiv.org', 'ar5iv.labs.arxiv.org', 'export.arxiv.org'].includes(host)) {
        const m = /^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?\/?$/i.exec(path)
        if (m && m[1] && ARXIV_ID_RE.test(m[1])) return m[1]
      }
      if (host === 'huggingface.co') {
        const m = /^\/papers\/([^/]+)\/?$/i.exec(path)
        if (m && m[1] && ARXIV_ID_RE.test(m[1])) return m[1]
      }
    } catch {
      // ignore
    }
    const citationArxiv = metaContent('citation_arxiv_id')
    if (citationArxiv && ARXIV_ID_RE.test(citationArxiv)) return citationArxiv
    return ''
  }

  function extractGitHubRepo(urlStr) {
    try {
      const u = new URL(urlStr)
      const host = u.hostname.toLowerCase().replace(/^www\./, '')
      if (host !== 'github.com') return ''
      const parts = u.pathname.split('/').filter(Boolean)
      if (parts.length < 2) return ''
      const reserved = new Set([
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
        'orgs',
        'login',
        'signup',
        'search',
        'features',
        'pricing',
        'about',
        'new',
      ])
      if (reserved.has(parts[0].toLowerCase())) return ''
      return `${parts[0]}/${parts[1].replace(/\.git$/i, '')}`
    } catch {
      return ''
    }
  }

  function detectPaperMetadata() {
    const href = window.location.href || ''
    const host = (window.location.hostname || '').toLowerCase().replace(/^www\./, '')
    const pathLower = (window.location.pathname || '').toLowerCase()
    const arxivId = extractArxivId(href)
    const doi = metaContent('citation_doi') || metaContent('dc.identifier') || ''
    let pdfUrl = metaContent('citation_pdf_url') || ''
    if (!pdfUrl && arxivId) {
      pdfUrl = `https://arxiv.org/pdf/${arxivId}.pdf`
    } else if (!pdfUrl && pathLower.endsWith('.pdf')) {
      pdfUrl = href
    } else if (!pdfUrl && host === 'openreview.net') {
      const oid = new URLSearchParams(window.location.search).get('id')
      if (oid) pdfUrl = `https://openreview.net/pdf?id=${encodeURIComponent(oid)}`
    }

    let title = metaContent('citation_title') || ''
    if (!title && (host === 'arxiv.org' || host === 'alphaxiv.org')) {
      const h1 = document.querySelector('h1.title, h1')
      if (h1) title = String(h1.textContent || '').replace(/^Title:\s*/i, '').trim()
    }
    const authors = metaList('citation_author')
    let abstract = metaContent('citation_abstract') || ''
    if (!abstract && host === 'arxiv.org') {
      const abs = document.querySelector('blockquote.abstract')
      if (abs) abstract = String(abs.textContent || '').replace(/^Abstract:\s*/i, '').trim()
    }

    const isPaperPage = Boolean(
      arxivId ||
        pdfUrl ||
        host === 'openreview.net' ||
        host === 'aclanthology.org' ||
        host === 'proceedings.neurips.cc' ||
        host === 'proceedings.mlr.press' ||
        host === 'openaccess.thecvf.com' ||
        pathLower.endsWith('.pdf'),
    )

    return {
      isPaperPage,
      arxivId,
      doi,
      pdfUrl,
      citationTitle: title,
      authors,
      abstract,
    }
  }

  function extractSelection() {
    try {
      const sel = window.getSelection()
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        return { text: '', html: '' }
      }
      const text = String(sel.toString() || '').trim()
      if (!text) return { text: '', html: '' }
      const container = document.createElement('div')
      for (let i = 0; i < sel.rangeCount; i++) {
        container.appendChild(sel.getRangeAt(i).cloneContents())
      }
      for (const node of container.querySelectorAll('script, style, noscript')) {
        node.remove()
      }
      return {
        text: text.slice(0, MAX_TEXT_CHARS),
        html: container.innerHTML.slice(0, MAX_HTML_CHARS),
      }
    } catch {
      return { text: '', html: '' }
    }
  }

  function pickMainContentElement() {
    const host = (window.location.hostname || '').toLowerCase().replace(/^www\./, '')
    if (host === 'github.com') {
      const readme =
        document.querySelector('#readme article.markdown-body') ||
        document.querySelector('article.markdown-body') ||
        document.querySelector('.markdown-body')
      if (readme && String(readme.innerText || '').trim().length > 80) {
        return readme
      }
    }
    if (host === 'arxiv.org') {
      const absMain = document.querySelector('#abs') || document.querySelector('.leftcolumn')
      if (absMain) return absMain
    }

    const candidates = [
      document.querySelector('article'),
      document.querySelector('main article'),
      document.querySelector('[role="main"] article'),
      document.querySelector('main'),
      document.querySelector('[role="main"]'),
      document.querySelector('.post-content, .article-content, .entry-content, .markdown-body, #content'),
    ].filter(Boolean)

    let best = null
    let bestScore = 0
    for (const el of candidates) {
      const len = String(el.innerText || '').trim().length
      if (len > bestScore) {
        bestScore = len
        best = el
      }
    }
    if (best && bestScore >= 120) return best
    return document.body
  }

  function cloneAndCleanContent(el) {
    if (!el) return { html: '', text: '' }
    const clone = el.cloneNode(true)
    for (const sel of NOISE_SELECTORS) {
      try {
        for (const n of clone.querySelectorAll(sel)) n.remove()
      } catch {
        // ignore invalid selector
      }
    }
    // Preserve KaTeX/MathJax TeX annotations cleanly
    for (const katex of clone.querySelectorAll('.katex')) {
      const ann = katex.querySelector('annotation[encoding="application/x-tex"]')
      if (ann && ann.textContent) {
        const span = document.createElement('span')
        const isBlock = Boolean(katex.closest('.katex-display'))
        span.textContent = isBlock ? `\n$$\n${ann.textContent.trim()}\n$$\n` : `$${ann.textContent.trim()}$`
        katex.replaceWith(span)
      }
    }
    const html = String(clone.innerHTML || '').trim().slice(0, MAX_HTML_CHARS)
    const text = String(clone.innerText || clone.textContent || '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, MAX_TEXT_CHARS)
    return { html, text }
  }

  function resolvePageTitle(paperMeta, githubRepo) {
    if (paperMeta.citationTitle) return paperMeta.citationTitle
    if (githubRepo) {
      const desc =
        document.querySelector('p.f4.my-3')?.textContent?.trim() ||
        metaContent('og:description') ||
        ''
      return desc ? `${githubRepo} — ${desc.slice(0, 100)}` : githubRepo
    }
    const ogTitle = metaContent('og:title')
    const docTitle = String(document.title || '').trim()
    return ogTitle && ogTitle.length >= 6 && ogTitle.length <= 200 ? ogTitle : docTitle || window.location.href
  }

  function extractPagePayload(options = {}) {
    const url = window.location.href || ''
    const paperMeta = detectPaperMetadata()
    const githubRepo = extractGitHubRepo(url)
    const title = resolvePageTitle(paperMeta, githubRepo)
    const selection = extractSelection()
    const preferSelection = options.mode === 'selection' || (options.mode !== 'article' && Boolean(selection.text))

    let html = ''
    let text = ''
    let usedMode = 'article'

    if (preferSelection && selection.text) {
      html = selection.html
      text = selection.text
      usedMode = 'selection'
    } else if (document.contentType === 'application/pdf' || url.toLowerCase().endsWith('.pdf')) {
      text = `PDF 页面：${title}\n链接：${url}`
      usedMode = 'pdf'
    } else {
      const mainEl = pickMainContentElement()
      const cleaned = cloneAndCleanContent(mainEl)
      html = cleaned.html
      text = cleaned.text
      if (!text && paperMeta.abstract) {
        text = `# ${title}\n\n${paperMeta.abstract}`
      }
      usedMode = 'article'
    }

    return {
      ok: true,
      url,
      title,
      host: (window.location.hostname || '').toLowerCase().replace(/^www\./, ''),
      mode: usedMode,
      hasSelection: Boolean(selection.text),
      selectionLength: selection.text.length,
      html,
      text,
      githubRepo,
      ...paperMeta,
    }
  }

  window.__SILING_WEB_EXTRACTOR__ = {
    extractPagePayload,
    detectPaperMetadata,
    extractGitHubRepo,
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return false
    if (message.type === 'SILING_EXTRACT_PAGE') {
      try {
        sendResponse(extractPagePayload({ mode: message.mode || 'auto' }))
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) })
      }
      return true
    }
    if (message.type === 'SILING_RADAR_REFRESH') {
      window.dispatchEvent(new CustomEvent('siling:radar-refresh'))
      sendResponse({ ok: true })
      return true
    }
    return false
  })
})()
