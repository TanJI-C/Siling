/**
 * UAW ChatGPT Web Companion — Content Script v0.4.0 (Bidirectional DOM Bridge)
 *
 * Safety & Policy boundaries (NON-NEGOTIABLE):
 * - ZERO cookie access, ZERO credential extraction, ZERO private ChatGPT HTTP API calls.
 * - NEVER bypasses, solves, clicks through, or waits out CAPTCHA / Cloudflare Turnstile /
 *   login walls. Explicitly detects them via `detectHumanIntervention()` and immediately
 *   emits `event: 'human_required', code: 'HUMAN_INTERVENTION_REQUIRED'` so the user
 *   handles them manually inside Chrome.
 */
(function initUawChatGptCompanion(root) {
  'use strict'

  const EXTRACTOR_VERSION = '0.4.0'
  const PILL_HOST_ID = 'uaw-companion-pill-host'
  const STREAM_HARD_TIMEOUT_MS = 170_000
  const STREAM_QUIET_COMPLETE_MS = 1500

  const COPY_CHROME_PATTERNS = [
    /^copy(\s+code)?$/i,
    /^copied!?$/i,
    /^edit$/i,
    /^run$/i,
    /^复制(代码)?$/,
    /^已复制!?$/,
    /^编辑$/,
  ]
  const ROLE_PREFIX_RE =
    /^(?:you\s+said|chatgpt\s+said|assistant\s+said|你说|用户说|chatgpt\s*说|助手说)\s*[:：]\s*/i
  const THINKING_PLACEHOLDER_RE =
    /^(?:thinking|thought\s+for\s+\d+\s*\w*|searching(?:\s+the\s+web)?|reading|analyzing|正在思考|思考中|已思考\s*\d*\s*秒?|搜索中|联网搜索中)[\s.…·]*$/i
  const DISCLAIMER_TEXT_RE =
    /^(?:chatgpt\s+can\s+make\s+mistakes|chatgpt\s*也可能会犯错|check\s+important\s+info|请核查重要信息)/i

  const CONTENT_BLOCK_SELECTOR =
    '[data-markdown-text-style="assistant-message"], [data-markdown-text-style], .markdown, .prose, [class*="markdown"], [class*="prose"], [data-message-content], .user-message-bubble-color, .whitespace-pre-wrap'
  const SUBSTANTIAL_DESCENDANT_SELECTOR =
    '[data-markdown-text-style], [data-chatgpt-selection-message-id], [data-start], .markdown, .prose, [class*="markdown"], [class*="prose"], [data-message-author-role], [data-message-content], [data-markdown-copy="code-block"], .whitespace-pre-wrap, .user-message-bubble-color, p, pre, ul, ol, table, blockquote, h1, h2, h3, h4'

  const HUMAN_CHALLENGE_TEXT_RE =
    /verify\s+you\s+are\s+human|just\s+a\s+moment\.\.\.|checking\s+your\s+browser|attention\s+required!\s*\|\s*cloudflare|验证您是真人|请验证您是人类|确认您是真人/i
  const RATE_LIMIT_TEXT_RE =
    /you've\s+reached\s+(?:the\s+)?(?:your\s+)?(?:current\s+)?usage\s+cap|you've\s+reached\s+.*limit|too\s+many\s+requests|已达到.*(?:上限|限制)|请求过于频繁/i

  function hashString(input) {
    const str = String(input || '')
    let h1 = 0x811c9dc5
    let h2 = 0x01000193
    for (let i = 0; i < str.length; i += 1) {
      const ch = str.charCodeAt(i)
      h1 ^= ch
      h1 = Math.imul(h1, 0x01000193)
      h2 ^= (ch + i) & 0xff
      h2 = Math.imul(h2, 0x85ebca6b)
    }
    const p1 = (h1 >>> 0).toString(16).padStart(8, '0')
    const p2 = (h2 >>> 0).toString(16).padStart(8, '0')
    return `${p1}${p2}`
  }

  function normalizeCompact(text) {
    return String(text || '').replace(/\s+/g, ' ').trim()
  }

  function parseConversationIdFromUrl(urlString, fallbackTitle = '') {
    const raw = String(urlString || '').trim()
    try {
      const parsed = new URL(raw)
      const path = parsed.pathname || ''
      const convMatch = path.match(/\/(?:g\/[^/?#]+\/)?c\/([a-zA-Z0-9_-]+)/)
      if (convMatch && convMatch[1]) {
        return convMatch[1]
      }
      const shareMatch = path.match(/\/share\/([a-zA-Z0-9_-]+)/)
      if (shareMatch && shareMatch[1]) {
        return `share-${shareMatch[1]}`
      }
      const normalized = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
      return `web-${hashString(`${normalized}::${String(fallbackTitle || '').trim()}`)}`
    } catch {
      const fallbackMatch = raw.match(/\/(?:g\/[^/?#]+\/)?c\/([a-zA-Z0-9_-]+)/)
      if (fallbackMatch && fallbackMatch[1]) {
        return fallbackMatch[1]
      }
      return `web-${hashString(`${raw}::${String(fallbackTitle || '').trim()}`)}`
    }
  }

  function cleanDocumentTitle(rawTitle, firstUserText = '') {
    let title = String(rawTitle || '').replace(/\s+/g, ' ').trim()
    title = title.replace(/\s*(?:\||-|—|–|·)\s*ChatGPT\s*$/i, '').trim()
    if (!title || /^chatgpt$/i.test(title) || /^new chat$/i.test(title)) {
      const firstLine = String(firstUserText || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean)
      if (firstLine) {
        return firstLine.replace(/\s+/g, ' ').slice(0, 80)
      }
      return 'ChatGPT 网页会话'
    }
    return title.slice(0, 140)
  }

  function getAttr(el, name) {
    if (!el || typeof el.getAttribute !== 'function') return ''
    return String(el.getAttribute(name) || '')
  }

  function getAttrNames(el) {
    if (!el) return []
    if (typeof el.getAttributeNames === 'function') {
      try {
        return Array.from(el.getAttributeNames())
      } catch {}
    }
    if (el.attributes && typeof el.attributes.length === 'number') {
      return Array.from(el.attributes).map((a) => String(a && a.name ? a.name : '')).filter(Boolean)
    }
    if (el.attrs && typeof el.attrs === 'object') {
      return Object.keys(el.attrs)
    }
    return []
  }

  function getClassList(el) {
    if (!el) return []
    const cls = typeof el.className === 'string' ? el.className : getAttr(el, 'class')
    return String(cls || '')
      .split(/\s+/)
      .map((c) => c.trim())
      .filter(Boolean)
  }

  function hasClass(el, className) {
    return getClassList(el).includes(className)
  }

  function hasClassSubstring(el, sub) {
    const low = sub.toLowerCase()
    return getClassList(el).some((c) => c.toLowerCase().includes(low))
  }

  function getTagName(el) {
    return el && el.tagName ? String(el.tagName).toLowerCase() : ''
  }

  function isElementNode(node) {
    return Boolean(node && node.nodeType === 1)
  }

  function isTextNode(node) {
    return Boolean(node && node.nodeType === 3)
  }

  function getChildNodes(node) {
    if (!node || !node.childNodes) return []
    return Array.from(node.childNodes)
  }

  function isAncestorOf(possibleAncestor, node) {
    if (!possibleAncestor || !node || possibleAncestor === node) return false
    if (typeof possibleAncestor.contains === 'function') {
      try {
        return Boolean(possibleAncestor.contains(node))
      } catch {
        // fall through
      }
    }
    let cur = node.parentNode
    while (cur) {
      if (cur === possibleAncestor) return true
      cur = cur.parentNode
    }
    return false
  }

  function queryOne(rootEl, selector) {
    if (!rootEl || typeof rootEl.querySelector !== 'function') return null
    try {
      return rootEl.querySelector(selector)
    } catch {
      return null
    }
  }

  function queryAll(rootEl, selector) {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return []
    try {
      return Array.from(rootEl.querySelectorAll(selector))
    } catch {
      return []
    }
  }

  function collectSearchRoots(rootEl) {
    const roots = []
    const seenRoots = new Set()

    function visit(scope) {
      if (!scope || seenRoots.has(scope)) return
      seenRoots.add(scope)
      roots.push(scope)
      const allEls = queryAll(scope, '*')
      for (const el of allEls) {
        if (!el) continue
        if ((el.id || getAttr(el, 'id')) === PILL_HOST_ID) continue
        if (el.shadowRoot) {
          visit(el.shadowRoot)
        }
      }
    }

    visit(rootEl)
    return roots
  }

  function queryAllInRoots(roots, selector) {
    const results = []
    const seen = new Set()
    for (const scope of roots) {
      for (const match of queryAll(scope, selector)) {
        if (!seen.has(match)) {
          seen.add(match)
          results.push(match)
        }
      }
    }
    return results
  }

  function queryAllDeep(rootEl, selector) {
    return queryAllInRoots(collectSearchRoots(rootEl), selector)
  }

  function extractRawText(node) {
    if (!node) return ''
    if (isTextNode(node)) return String(node.nodeValue ?? node.textContent ?? '')
    if (typeof node.textContent === 'string') return node.textContent
    return getChildNodes(node).map(extractRawText).join('')
  }

  function isElementHidden(el) {
    if (!el || !isElementNode(el)) return true
    if (getAttr(el, 'hidden') !== '' || el.hidden === true) return true
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden')) return true
    const inlineStyle = getAttr(el, 'style')
    if (inlineStyle && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(inlineStyle)) return true
    return false
  }

  function isRendered(el) {
    if (!el || isElementHidden(el)) return false
    return typeof el.checkVisibility !== 'function' || el.checkVisibility({ visibilityProperty: true })
  }

  function findConversationMain(doc) {
    return queryAll(doc, 'main').find(isRendered) || null
  }

  function findComposerElement(doc) {
    const selectors = [
      '#prompt-textarea',
      'form [contenteditable="true"]',
      'div.ProseMirror[contenteditable="true"]',
      'textarea[data-id="root"]',
      '[role="textbox"][contenteditable="true"]',
    ]
    for (const sel of selectors) {
      const candidates = queryAll(doc, sel)
      for (const el of candidates) {
        if (!isRendered(el)) continue
        const response = el.closest?.(
          '[data-chatgpt-assistant-response], [data-message-author-role="assistant"], [data-markdown-copy="rich-block"]',
        )
        if (response) continue
        if (el.disabled || getAttr(el, 'disabled') !== '' || getAttr(el, 'aria-disabled') === 'true') {
          continue
        }
        return el
      }
    }
    return null
  }

  function findSendButton(doc) {
    const selectors = [
      '[data-testid="send-button"]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="发送"]',
      'form button[type="submit"]',
    ]
    for (const sel of selectors) {
      const candidates = queryAll(doc, sel)
      for (const btn of candidates) {
        if (!isRendered(btn)) continue
        if (btn.disabled || getAttr(btn, 'disabled') !== '' || getAttr(btn, 'aria-disabled') === 'true') {
          continue
        }
        return btn
      }
    }
    return null
  }

  function findStopButton(doc) {
    const selectors = [
      '[data-testid="stop-button"]',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="停止"]',
      'button[aria-label*="中断"]',
    ]
    for (const sel of selectors) {
      const candidates = queryAll(doc, sel)
      for (const btn of candidates) {
        if (!isRendered(btn)) continue
        return btn
      }
    }
    return null
  }

  function containsComposerOrForm(el) {
    if (!el || !isElementNode(el)) return false
    const tag = getTagName(el)
    if (tag === 'form') return true
    if ((el.id || getAttr(el, 'id')) === 'prompt-textarea') return true
    if (getAttr(el, 'contenteditable') === 'true' || hasClass(el, 'ProseMirror')) return true
    return Boolean(queryOne(el, 'form, #prompt-textarea, [contenteditable="true"], .ProseMirror'))
  }

  /**
   * Pure read-only detector for Cloudflare Turnstile / CAPTCHA / login walls / rate-limit walls.
   * NEVER interacts with or attempts to bypass any verification element.
   */
  function detectHumanIntervention(doc, loc) {
    const href = String((loc && loc.href) || (doc && doc.URL) || '').trim()
    try {
      const parsed = new URL(href)
      if (/challenges\.cloudflare\.com/i.test(parsed.hostname)) {
        return {
          required: true,
          reason: '检测到 Cloudflare 人机验证页面，请切回 Chrome 手动完成后重试。',
        }
      }
      if (/^\/auth\/(?:login|error|challenge|callback)/i.test(parsed.pathname || '')) {
        return {
          required: true,
          reason: '检测到 ChatGPT 登录页面，请先在 Chrome 标签页中手动登录后重试。',
        }
      }
    } catch {
      // ignore invalid URL
    }

    const challengeSelectors = [
      '#challenge-running',
      '#cf-challenge-running',
      '#cf-wrapper',
      '.cf-turnstile',
      'iframe[src*="challenges.cloudflare.com"]',
      'iframe[src*="turnstile"]',
      'iframe[src*="recaptcha"]',
      'iframe[src*="hcaptcha"]',
      'iframe[title*="cloudflare" i]',
      'iframe[title*="human" i]',
      '[data-testid="cf-challenge"]',
    ]
    for (const sel of challengeSelectors) {
      const found = queryOne(doc, sel)
      if (found && !isElementHidden(found)) {
        return {
          required: true,
          reason: '检测到 Cloudflare / Turnstile 人机验证，请切回 Chrome 的 chatgpt.com 标签页手动完成后重试。',
        }
      }
    }

    const iframes = queryAll(doc, 'iframe')
    for (const frame of iframes) {
      if (isElementHidden(frame)) continue
      const src = getAttr(frame, 'src')
      const title = getAttr(frame, 'title')
      if (
        /challenges\.cloudflare\.com|turnstile|recaptcha|hcaptcha/i.test(src) ||
        /cloudflare|verify.*human|人机/i.test(title)
      ) {
        return {
          required: true,
          reason: '检测到人机验证窗口（Turnstile / CAPTCHA），请切回 Chrome 的 chatgpt.com 标签页手动完成后重试。',
        }
      }
    }

    const titleText = String((doc && doc.title) || '')
    if (HUMAN_CHALLENGE_TEXT_RE.test(titleText)) {
      return {
        required: true,
        reason: '检测到人机验证提示（Verify you are human），请切回 Chrome 的 chatgpt.com 标签页手动完成后重试。',
      }
    }

    const composer = findComposerElement(doc)

    const loginButtons = [
      ...queryAll(doc, '[data-testid="login-button"]'),
      ...queryAll(doc, '[data-testid="welcome-login-button"]'),
    ].filter((el) => !isElementHidden(el))
    if (loginButtons.length > 0) {
      const inDialog = loginButtons.some((btn) => {
        let cur = btn.parentNode
        while (cur && isElementNode(cur)) {
          if (getAttr(cur, 'role').toLowerCase() === 'dialog') return true
          cur = cur.parentNode
        }
        return false
      })
      if (!composer || inDialog) {
        return {
          required: true,
          reason: '检测到 ChatGPT 登录已过期或未登录，请切回 Chrome 的 chatgpt.com 标签页登录后重试。',
        }
      }
    }

    const bodyText = extractRawText(doc && (doc.body || doc)).slice(0, 12_000)
    if (HUMAN_CHALLENGE_TEXT_RE.test(bodyText)) {
      return {
        required: true,
        reason: '检测到人机验证提示，请切回 Chrome 的 chatgpt.com 标签页手动完成后重试。',
      }
    }

    if (!composer && RATE_LIMIT_TEXT_RE.test(bodyText)) {
      return {
        required: true,
        reason: '检测到 ChatGPT 对话额度或频率受限，请切回 Chrome 的 chatgpt.com 标签页查看。',
      }
    }

    return { required: false }
  }

  function isExcludedUiElement(el) {
    if (!isElementNode(el)) return false
    const id = el.id || getAttr(el, 'id')
    if (id === PILL_HOST_ID || id === 'prompt-textarea') return true
    const tag = getTagName(el)
    if (tag === 'form' || tag === 'nav' || tag === 'aside' || tag === 'header' || tag === 'footer') {
      return true
    }
    if (getAttr(el, 'contenteditable') === 'true' || hasClass(el, 'ProseMirror')) return true
    if (getAttr(el, 'data-markdown-copy') === 'exclude') return true
    const role = getAttr(el, 'role').toLowerCase()
    if (role === 'navigation' || role === 'complementary' || role === 'dialog') return true
    return false
  }

  function isInsideExcludedUi(node, stopAt = null) {
    let cur = node
    while (cur && cur !== stopAt) {
      if (isElementNode(cur) && isExcludedUiElement(cur)) return true
      cur = cur.parentNode
    }
    return false
  }

  function filterTopLevelNonNested(elements) {
    const unique = []
    const seen = new Set()
    for (const el of elements) {
      if (!el || seen.has(el)) continue
      seen.add(el)
      unique.push(el)
    }
    return unique.filter((el) => !unique.some((other) => other !== el && isAncestorOf(other, el)))
  }

  function sortElementsInDocumentOrder(elements, rootScope) {
    if (elements.length <= 1) return elements
    const orderMap = new Map()
    let idx = 0
    const walk = (node) => {
      if (!node) return
      if (isElementNode(node)) {
        orderMap.set(node, idx++)
      }
      for (const ch of getChildNodes(node)) {
        walk(ch)
      }
      if (node.shadowRoot) walk(node.shadowRoot)
    }
    walk(rootScope)
    return elements.slice().sort((a, b) => {
      const ia = orderMap.has(a) ? orderMap.get(a) : Number.MAX_SAFE_INTEGER
      const ib = orderMap.has(b) ? orderMap.get(b) : Number.MAX_SAFE_INTEGER
      return ia - ib
    })
  }

  function hasSubstantialContentDescendant(el) {
    return Boolean(queryOne(el, SUBSTANTIAL_DESCENDANT_SELECTOR))
  }

  function extractKatexAnnotation(el) {
    const texAnn =
      queryOne(el, 'annotation[encoding="application/x-tex"]') ||
      queryOne(el, 'annotation')
    if (texAnn) {
      const tex = extractRawText(texAnn).trim()
      if (tex) return tex
    }
    return ''
  }

  function extractCodeTextWithoutChrome(node) {
    if (!node) return ''
    if (isTextNode(node)) return String(node.nodeValue ?? node.textContent ?? '')
    if (!isElementNode(node)) return ''
    const tag = getTagName(node)
    if (tag === 'button' || tag === 'svg' || tag === 'script' || tag === 'style') return ''
    if (getAttr(node, 'data-markdown-copy') === 'exclude') return ''
    return getChildNodes(node).map(extractCodeTextWithoutChrome).join('')
  }

  function extractCodeBlockInfo(preEl) {
    const editor = queryOne(preEl, '.cm-content')
    const codeEl = editor || queryOne(preEl, 'code')
    let lang = getAttr(preEl, 'data-language').trim().toLowerCase()

    if (!lang && codeEl) {
      lang = getAttr(codeEl, 'data-language').trim().toLowerCase()
      if (!lang) {
        for (const cls of getClassList(codeEl)) {
          const m = cls.match(/^(?:language|lang)-([a-zA-Z0-9_+#.-]+)$/i)
          if (m && m[1]) {
            lang = m[1].toLowerCase()
            break
          }
        }
      }
    }

    if (!lang) {
      const candidates = queryAll(preEl, 'span, div')
      for (const node of candidates) {
        if (codeEl && (node === codeEl || isAncestorOf(codeEl, node) || isAncestorOf(node, codeEl))) {
          continue
        }
        const txt = extractRawText(node).trim()
        if (!txt || txt.length > 24 || /\s{2,}|\n/.test(txt)) continue
        if (COPY_CHROME_PATTERNS.some((re) => re.test(txt))) continue
        if (/^[a-zA-Z0-9_+#.-]+$/.test(txt)) {
          lang = txt.toLowerCase()
          break
        }
      }
    }

    const lines = editor ? queryAll(editor, '.cm-line') : []
    const rawCode = codeEl ? extractRawText(codeEl) : extractCodeTextWithoutChrome(preEl)
    let codeText = lines.length ? lines.map(extractRawText).join('\n') : rawCode
    codeText = codeText.replace(/\r\n/g, '\n').replace(/\n$/, '')
    const maxTicks = Math.max(
      2,
      ...(codeText.match(/`+/g) || []).map((run) => run.length),
    )
    const fence = '`'.repeat(Math.max(3, maxTicks + 1))
    return `\n\n${fence}${lang}\n${codeText}\n${fence}\n\n`
  }

  function formatInlineCode(text) {
    const raw = String(text || '').replace(/\r?\n/g, ' ')
    if (!raw) return ''
    const maxTicks = Math.max(0, ...(raw.match(/`+/g) || []).map((r) => r.length))
    const delim = '`'.repeat(maxTicks + 1)
    const needsPad = raw.startsWith('`') || raw.endsWith('`')
    return needsPad ? `${delim} ${raw} ${delim}` : `${delim}${raw}${delim}`
  }

  function shouldSkipElement(el) {
    const id = el.id || getAttr(el, 'id')
    if (id === PILL_HOST_ID || id === 'prompt-textarea') return true

    const tag = getTagName(el)
    if (
      tag === 'script' ||
      tag === 'style' ||
      tag === 'noscript' ||
      tag === 'svg' ||
      tag === 'button' ||
      tag === 'textarea' ||
      tag === 'select' ||
      tag === 'canvas' ||
      tag === 'iframe' ||
      tag === 'form' ||
      tag === 'nav' ||
      tag === 'aside' ||
      tag === 'audio' ||
      tag === 'video'
    ) {
      return true
    }

    if (getAttr(el, 'contenteditable') === 'true' || hasClass(el, 'ProseMirror')) return true
    if (getAttr(el, 'data-markdown-copy') === 'exclude') return true
    if (hasClass(el, 'sr-only')) return true

    if (getAttr(el, 'aria-hidden') === 'true') {
      return !hasSubstantialContentDescendant(el)
    }

    const testId = getAttr(el, 'data-testid')
    if (
      testId &&
      /(copy|feedback|action|toolbar|audio|regenerate|citation-pill-button|thumb|read-aloud|voice)/i.test(testId)
    ) {
      return !hasSubstantialContentDescendant(el)
    }

    return false
  }

  function renderTableToMarkdown(tableEl, ctx) {
    const rows = queryAll(tableEl, 'tr')
    if (!rows.length) return ''

    const matrix = []
    for (const tr of rows) {
      const cells = getChildNodes(tr).filter((n) => {
        if (!isElementNode(n)) return false
        const t = getTagName(n)
        return t === 'th' || t === 'td'
      })
      if (!cells.length) continue
      const rowValues = cells.map((cell) => {
        const md = renderChildren(cell, { ...ctx, inTableCell: true })
          .replace(/\r?\n+/g, ' ')
          .replace(/\s+/g, ' ')
          .replace(/\|/g, '\\|')
          .trim()
        return md
      })
      matrix.push(rowValues)
    }

    if (!matrix.length) return ''
    const colCount = Math.max(...matrix.map((r) => r.length))
    if (colCount === 0) return ''

    const padRow = (row) => {
      const copy = row.slice()
      while (copy.length < colCount) copy.push('')
      return `| ${copy.join(' | ')} |`
    }

    const header = padRow(matrix[0])
    const separator = `| ${Array(colCount).fill('---').join(' | ')} |`
    const body = matrix.slice(1).map(padRow)
    return `\n\n${[header, separator, ...body].join('\n')}\n\n`
  }

  function renderListToMarkdown(listEl, ctx) {
    const ordered = getTagName(listEl) === 'ol'
    const startAttr = Number.parseInt(getAttr(listEl, 'start'), 10)
    let index = Number.isFinite(startAttr) && startAttr > 0 ? startAttr : 1
    const depth = ctx.listDepth || 0
    const indent = '  '.repeat(depth)

    const items = getChildNodes(listEl).filter((n) => isElementNode(n) && getTagName(n) === 'li')
    if (!items.length) return ''

    const lines = []
    for (const li of items) {
      const marker = ordered ? `${index}. ` : '- '
      index += 1

      let checkboxPrefix = ''
      const firstInput = queryOne(li, 'input[type="checkbox"]')
      if (firstInput) {
        const checked = Boolean(firstInput.checked || getAttr(firstInput, 'checked') !== '')
        checkboxPrefix = checked ? '[x] ' : '[ ] '
      }

      const content = renderChildren(li, { ...ctx, listDepth: depth + 1 })
        .replace(/^\n+|\n+$/g, '')
        .replace(/\n{3,}/g, '\n\n')

      if (!content) continue
      const subLines = content.split('\n')
      const first = `${indent}${marker}${checkboxPrefix}${subLines[0]}`
      const rest = subLines.slice(1).map((line) => {
        if (!line.trim()) return ''
        if (/^\s*(?:[-*]|\d+\.)\s/.test(line)) return line
        return `${indent}  ${line}`
      })
      lines.push([first, ...rest].join('\n'))
    }

    const joined = lines.join('\n')
    return depth === 0 ? `\n\n${joined}\n\n` : `\n${joined}`
  }

  function renderChildren(node, ctx) {
    const parts = []
    for (const child of getChildNodes(node)) {
      parts.push(htmlNodeToMarkdown(child, ctx))
    }
    return parts.join('')
  }

  function htmlNodeToMarkdown(node, ctx = { listDepth: 0, inPre: false, inTableCell: false }) {
    if (!node) return ''

    if (isTextNode(node)) {
      const raw = String(node.nodeValue ?? node.textContent ?? '')
      if (ctx.inPre) return raw
      if (!raw) return ''
      if (/^[\t\r\n]+$/.test(raw)) return ''
      return raw.replace(/\r\n/g, '\n')
    }

    if (!isElementNode(node)) return ''

    if (hasClass(node, 'katex-display')) {
      const tex = extractKatexAnnotation(node)
      if (tex) return `\n\n$$\n${tex}\n$$\n\n`
    }
    if (hasClass(node, 'katex')) {
      const tex = extractKatexAnnotation(node)
      if (tex) return `$${tex}$`
    }

    if (shouldSkipElement(node)) return ''

    if (getAttr(node, 'data-markdown-copy') === 'rich-block') {
      const markdown = getAttr(node, 'data-markdown-copy-text')
      if (markdown) return `\n\n${markdown}\n\n`
      const content = queryOne(node, '[data-markdown-copy-content]')
      if (content) {
        const editor = queryOne(content, '[contenteditable="true"]') || content
        return renderChildren(editor, ctx)
      }
    }

    if (getAttr(node, 'data-markdown-copy') === 'code-block') {
      return extractCodeBlockInfo(node)
    }

    const tag = getTagName(node)

    switch (tag) {
      case 'pre':
        return extractCodeBlockInfo(node)

      case 'code': {
        if (ctx.inPre) return extractRawText(node)
        const text = extractRawText(node)
        return formatInlineCode(text)
      }

      case 'br':
        return '\n'

      case 'hr':
        return '\n\n---\n\n'

      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6': {
        const level = Number(tag.slice(1))
        const headingText = renderChildren(node, ctx).replace(/\s+/g, ' ').trim()
        if (!headingText) return ''
        return `\n\n${'#'.repeat(level)} ${headingText}\n\n`
      }

      case 'p': {
        const inner = renderChildren(node, ctx).trim()
        if (!inner) return ''
        return ctx.inTableCell ? inner : `\n\n${inner}\n\n`
      }

      case 'strong':
      case 'b': {
        const inner = renderChildren(node, ctx).trim()
        return inner ? `**${inner}**` : ''
      }

      case 'em':
      case 'i': {
        const inner = renderChildren(node, ctx).trim()
        return inner ? `*${inner}*` : ''
      }

      case 'del':
      case 's': {
        const inner = renderChildren(node, ctx).trim()
        return inner ? `~~${inner}~~` : ''
      }

      case 'a': {
        const href = getAttr(node, 'href').trim()
        const label = renderChildren(node, ctx).replace(/\s+/g, ' ').trim()
        if (!href || /^(?:javascript:|#)/i.test(href)) {
          return label
        }
        if (!label) return href
        if (label === href) return href
        return `[${label}](${href})`
      }

      case 'img': {
        const src = getAttr(node, 'src').trim()
        const alt = getAttr(node, 'alt').replace(/\s+/g, ' ').trim()
        if (!src || /^data:image\/svg\+xml/i.test(src)) return alt
        return `![${alt || 'image'}](${src})`
      }

      case 'blockquote': {
        const inner = renderChildren(node, ctx).trim()
        if (!inner) return ''
        const quoted = inner
          .split('\n')
          .map((line) => (line.trim() ? `> ${line}` : '>'))
          .join('\n')
        return `\n\n${quoted}\n\n`
      }

      case 'ul':
      case 'ol':
        return renderListToMarkdown(node, ctx)

      case 'table':
        return renderTableToMarkdown(node, ctx)

      case 'input':
        return ''

      default: {
        const inner = renderChildren(node, ctx)
        if (node.getAttribute('data-d-default-strong') !== null && inner.trim() && !queryOne(node, 'strong, b')) {
          return `**${inner.trim()}**`
        }
        if (getAttr(node, 'data-d-font-style') === 'italic' && inner.trim()) {
          return `*${inner.trim()}*`
        }
        return inner
      }
    }
  }

  function normalizeMarkdownOutput(text) {
    const output = []
    let fence = ''
    for (const line of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
      if (fence) {
        output.push(line)
        if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = ''
      } else {
        if (marker) fence = marker[1]
        const normalized = line.replace(/\u00a0/g, ' ').trimEnd()
        if (normalized || output.at(-1) !== '') output.push(normalized)
      }
    }
    return output.join('\n').trim()
  }

  function stripRolePrefix(text) {
    return String(text || '').replace(ROLE_PREFIX_RE, '').trim()
  }

  function extractVisibleTextFallback(node) {
    if (!node) return ''
    if (isTextNode(node)) return String(node.nodeValue ?? node.textContent ?? '')
    if (!isElementNode(node)) return ''
    if (shouldSkipElement(node)) return ''
    const tag = getTagName(node)
    const inner = getChildNodes(node).map(extractVisibleTextFallback).join('')
    if (
      tag === 'p' ||
      tag === 'div' ||
      tag === 'li' ||
      tag === 'tr' ||
      tag === 'br' ||
      tag === 'section' ||
      tag === 'article' ||
      /^h[1-6]$/.test(tag)
    ) {
      return `${inner}\n`
    }
    return inner
  }

  function extractModelName(doc, messageElements = []) {
    for (let i = messageElements.length - 1; i >= 0; i -= 1) {
      const slug = getAttr(messageElements[i], 'data-message-model-slug').trim()
      if (slug) return slug.slice(0, 64)
    }
    const slugEls = queryAllDeep(doc, '[data-message-model-slug]')
    for (let i = slugEls.length - 1; i >= 0; i -= 1) {
      const slug = getAttr(slugEls[i], 'data-message-model-slug').trim()
      if (slug) return slug.slice(0, 64)
    }

    const selectors = [
      '[data-testid="model-switcher-dropdown-button"]',
      'button[aria-label*="Model selector" i]',
      'button[aria-label*="模型"]',
      'header [data-testid*="model"]',
    ]
    for (const sel of selectors) {
      const el = queryOne(doc, sel)
      if (!el) continue
      if (queryOne(el, '[data-effort-only]')) continue
      const text = extractRawText(el).replace(/\s+/g, ' ').trim()
      if (text && text.length <= 64) {
        return text
      }
    }
    return ''
  }

  function normalizeRole(rawRole) {
    const r = String(rawRole || '').trim().toLowerCase()
    if (r === 'user' || r === 'human' || r === 'you') return 'user'
    if (r === 'assistant' || r === 'model' || r === 'chatgpt' || r === 'agent') return 'assistant'
    if (r === 'system') return 'system'
    return ''
  }

  function inferRoleFromHeadingText(text) {
    const low = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase()
    if (!low) return ''
    if (
      low.includes('you said') ||
      low.includes('你说') ||
      low.includes('用户说') ||
      /^用户\s*[:：]?$/.test(low)
    ) {
      return 'user'
    }
    if (
      low.includes('chatgpt said') ||
      low.includes('chatgpt 说') ||
      low.includes('chatgpt说') ||
      low.includes('assistant said') ||
      low.includes('助手说') ||
      low.includes('gpt 说')
    ) {
      return 'assistant'
    }
    return ''
  }

  function hasAssistantRichStructure(el) {
    if (!el || !isElementNode(el)) return false
    if (getAttr(el, 'data-markdown-text-style') === 'assistant-message') return true
    if (getAttr(el, 'data-start') !== '') return true
    if (
      queryOne(
        el,
        '[data-markdown-text-style="assistant-message"], [data-start], [data-markdown-copy="code-block"], pre, table, ul, ol, blockquote, h1, h2, h3, h4',
      )
    ) {
      return true
    }
    // Check for assistant-only action buttons (regenerate / thumb / good response)
    const buttons = queryAll(el, 'button')
    for (const btn of buttons) {
      const meta = `${getAttr(btn, 'aria-label')} ${getAttr(btn, 'data-testid')}`.toLowerCase()
      if (/regenerate|good-response|bad-response|thumb|read-aloud|重新生成|赞|踩/.test(meta)) {
        return true
      }
    }
    return false
  }

  function inferRoleFromElement(el, options = {}) {
    if (!el || !isElementNode(el)) return ''

    // 0. Explicit 2026 assistant markdown style attribute
    if (
      getAttr(el, 'data-markdown-text-style') === 'assistant-message' ||
      queryOne(el, '[data-markdown-text-style="assistant-message"]')
    ) {
      return 'assistant'
    }

    // 1. Direct role attributes on element itself
    const directAttrs = ['data-message-author-role', 'data-turn', 'data-author-role', 'data-role']
    for (const attr of directAttrs) {
      const role = normalizeRole(getAttr(el, attr))
      if (role) return role
    }

    // 2. Role attributes on descendant nodes
    const innerRoleEl =
      queryOne(el, '[data-message-author-role]') ||
      queryOne(el, '[data-turn]') ||
      queryOne(el, '[data-author-role]')
    if (innerRoleEl) {
      for (const attr of directAttrs) {
        const role = normalizeRole(getAttr(innerRoleEl, attr))
        if (role) return role
      }
    }

    // 3. Sent prompt exact match hint (during live send)
    if (options.sentPrompt) {
      const target = normalizeCompact(options.sentPrompt)
      const actual = normalizeCompact(extractVisibleTextFallback(el))
      if (target && actual && actual === target) {
        return 'user'
      }
    }

    // 4. Test ID & class hints on element
    const testId = getAttr(el, 'data-testid').toLowerCase()
    if (/(?:^|[-_])user(?:[-_]|$)/.test(testId)) return 'user'
    if (/(?:^|[-_])(?:assistant|agent|response)(?:[-_]|$)/.test(testId)) return 'assistant'

    const cls = getClassList(el).join(' ').toLowerCase()
    if (hasClass(el, 'user-message-bubble-color') || /\buser-(?:turn|message)\b/.test(cls)) {
      return 'user'
    }
    if (/\b(?:agent|assistant)-(?:turn|message)\b/.test(cls)) {
      return 'assistant'
    }

    // 5. Screen-reader headings
    const srNodes = queryAll(el, '.sr-only, h5, h6, h4')
    for (const sr of srNodes) {
      const inferred = inferRoleFromHeadingText(extractRawText(sr))
      if (inferred) return inferred
    }

    const ariaRole = inferRoleFromHeadingText(getAttr(el, 'aria-label'))
    if (ariaRole) return ariaRole

    // 6. Structural hints
    const hasUserBubble = Boolean(
      hasClass(el, 'user-message-bubble-color') || queryOne(el, '.user-message-bubble-color'),
    )
    const hasMarkdownProse = Boolean(
      hasClass(el, 'markdown') ||
        hasClass(el, 'prose') ||
        hasClassSubstring(el, 'markdown') ||
        queryOne(el, '.markdown, .prose, [class*="markdown"], [data-markdown-text-style]'),
    )
    if (hasUserBubble && !hasMarkdownProse) return 'user'
    if (hasMarkdownProse && !hasUserBubble) return 'assistant'

    if (hasAssistantRichStructure(el) && !hasUserBubble) {
      return 'assistant'
    }

    if (
      (hasClass(el, 'whitespace-pre-wrap') || queryOne(el, '.whitespace-pre-wrap')) &&
      !hasAssistantRichStructure(el) &&
      !queryOne(el, 'p')
    ) {
      return 'user'
    }

    // 7. Ancestor walk
    if (options.checkAncestors) {
      let cur = el.parentNode
      let steps = 0
      while (cur && steps < 5 && isElementNode(cur)) {
        for (const attr of directAttrs) {
          const role = normalizeRole(getAttr(cur, attr))
          if (role) return role
        }
        const curCls = getClassList(cur).join(' ').toLowerCase()
        if (
          hasClass(cur, 'user-message-bubble-color') ||
          /\b(?:items-end|justify-end|user-turn)\b/.test(curCls)
        ) {
          return 'user'
        }
        if (/\b(?:agent-turn|assistant-turn)\b/.test(curCls)) {
          return 'assistant'
        }
        const srHead = queryOne(cur, '.sr-only, h5, h6')
        if (srHead) {
          const inferred = inferRoleFromHeadingText(extractRawText(srHead))
          if (inferred) return inferred
        }
        cur = cur.parentNode
        steps += 1
      }
      if (hasClass(el, 'markdown') || hasClass(el, 'prose') || hasClassSubstring(el, 'markdown')) {
        return 'assistant'
      }
    }

    return ''
  }

  function extractSingleContentBlock(blockEl, role) {
    if (!blockEl) return ''
    const hasRichChildren = Boolean(
      queryOne(
        blockEl,
        'pre, table, ul, ol, h1, h2, h3, .katex, .katex-display, [data-markdown-copy="code-block"]',
      ),
    )
    if (role === 'user' && hasClass(blockEl, 'whitespace-pre-wrap') && !hasRichChildren) {
      const raw = normalizeMarkdownOutput(extractVisibleTextFallback(blockEl) || extractRawText(blockEl))
      if (raw) return raw
    }
    return normalizeMarkdownOutput(
      htmlNodeToMarkdown(blockEl, { listDepth: 0, inPre: false, inTableCell: false }),
    )
  }

  function isDirectContentBlock(el) {
    if (!isElementNode(el)) return false
    return (
      getAttr(el, 'data-markdown-text-style') !== '' ||
      hasClass(el, 'markdown') ||
      hasClass(el, 'prose') ||
      hasClass(el, 'whitespace-pre-wrap') ||
      getAttr(el, 'data-message-content') !== ''
    )
  }

  function extractMessageMarkdown(messageEl, role) {
    if (!messageEl) return ''

    if (isDirectContentBlock(messageEl)) {
      const directBlock = extractSingleContentBlock(messageEl, role)
      if (directBlock) return directBlock
    }

    const rawBlocks = queryAll(messageEl, CONTENT_BLOCK_SELECTOR).filter(
      (el) => !isInsideExcludedUi(el, messageEl) && !shouldSkipElement(el),
    )
    const contentBlocks = filterTopLevelNonNested(rawBlocks)

    const chunks = []
    const seenChunkSet = new Set()
    for (const block of contentBlocks) {
      const piece = extractSingleContentBlock(block, role)
      if (piece && !seenChunkSet.has(piece)) {
        seenChunkSet.add(piece)
        chunks.push(piece)
      }
    }
    if (chunks.length > 0) {
      return normalizeMarkdownOutput(chunks.join('\n\n'))
    }

    const directMd = normalizeMarkdownOutput(
      htmlNodeToMarkdown(messageEl, { listDepth: 0, inPre: false, inTableCell: false }),
    )
    if (directMd) return directMd

    const walkedText = normalizeMarkdownOutput(stripRolePrefix(extractVisibleTextFallback(messageEl)))
    if (walkedText) return walkedText

    if (typeof messageEl.innerText === 'string') {
      const inner = normalizeMarkdownOutput(stripRolePrefix(messageEl.innerText))
      if (inner) return inner
    }

    return ''
  }

  function extractMessagesFromTurnNodes(nodes, options = {}) {
    const {
      allowParityFallback = true,
      checkAncestors = false,
      idPrefix = 'msg',
      sentPrompt = '',
      userAnchors = null,
    } = options
    const messages = []
    const seenIds = new Set()

    const cleanedNodes = filterTopLevelNonNested(
      nodes.filter((n) => n && !isInsideExcludedUi(n) && !containsComposerOrForm(n)),
    )

    for (let idx = 0; idx < cleanedNodes.length; idx += 1) {
      const node = cleanedNodes[idx]

      const innerRoleNodes = queryAll(node, '[data-message-author-role]').filter(
        (child) => child !== node && !isInsideExcludedUi(child, node),
      )
      if (innerRoleNodes.length > 1) {
        const subMsgs = extractMessagesFromTurnNodes(innerRoleNodes, {
          allowParityFallback: false,
          checkAncestors: false,
          idPrefix: `${idPrefix}-${idx + 1}`,
          sentPrompt,
        })
        for (const m of subMsgs) {
          if (!seenIds.has(m.id)) {
            seenIds.add(m.id)
            messages.push(m)
          }
        }
        continue
      }

      let role = inferRoleFromElement(node, { checkAncestors, sentPrompt })
      if (!role && userAnchors && userAnchors.length > 0) {
        const holdsUserAnchor = userAnchors.some((ua) => ua === node || isAncestorOf(node, ua))
        if (holdsUserAnchor && !hasAssistantRichStructure(node)) {
          role = 'user'
        } else if (!holdsUserAnchor) {
          role = 'assistant'
        }
      }
      if (!role && allowParityFallback) {
        const prevRole = messages.length > 0 ? messages[messages.length - 1].role : ''
        role = prevRole === 'user' ? 'assistant' : messages.length % 2 === 0 ? 'user' : 'assistant'
      }
      if (!role || role === 'system') continue

      const explicitId =
        getAttr(node, 'data-message-id').trim() ||
        getAttr(node, 'data-chatgpt-selection-message-id').trim() ||
        getAttr(node, 'data-turn-id').trim() ||
        getAttr(node, 'data-testid').trim()
      const msgId = explicitId || `${idPrefix}-${idx + 1}`
      if (explicitId && seenIds.has(msgId)) continue

      const markdown = extractMessageMarkdown(node, role)
      if (!markdown) continue

      const prev = messages[messages.length - 1]
      if (prev && prev.role === role && prev.content === markdown) continue

      seenIds.add(msgId)
      messages.push({
        id: msgId,
        role,
        content: markdown,
        text: markdown,
      })
    }

    return messages
  }

  function findUserAnchorElements(doc, mainScope, sentPrompt = '') {
    const scope = mainScope || doc.body || doc
    const anchors = []
    const seen = new Set()
    const add = (el) => {
      if (!el || seen.has(el) || isInsideExcludedUi(el) || containsComposerOrForm(el)) return
      if (!normalizeCompact(extractVisibleTextFallback(el))) return
      seen.add(el)
      anchors.push(el)
    }

    for (const el of queryAllDeep(scope, '.user-message-bubble-color')) {
      add(el)
    }
    for (const el of queryAllDeep(scope, '.whitespace-pre-wrap')) {
      if (!hasAssistantRichStructure(el)) add(el)
    }

    if (sentPrompt) {
      const target = normalizeCompact(sentPrompt)
      if (target) {
        const all = queryAllDeep(scope, 'div, p, span')
        const matches = []
        for (const el of all) {
          if (isInsideExcludedUi(el) || containsComposerOrForm(el)) continue
          const txt = normalizeCompact(extractVisibleTextFallback(el))
          if (txt === target) matches.push(el)
        }
        // Keep deepest exact matches
        const deepest = matches.filter((el) => !matches.some((other) => other !== el && isAncestorOf(el, other)))
        for (const el of deepest) add(el)
      }
    }

    return filterTopLevelNonNested(anchors)
  }

  function collectMainTurnContainers(doc) {
    const mainEl = findConversationMain(doc)
    const raw = mainEl
      ? queryAllDeep(mainEl, 'article, section')
      : queryAllDeep(doc, 'article, section[data-turn], section[data-testid^="conversation-turn"]')

    const valid = raw.filter((el) => {
      if (!el || isInsideExcludedUi(el) || containsComposerOrForm(el)) return false
      if (hasSubstantialContentDescendant(el)) return true
      return extractRawText(el).trim().length > 0
    })

    return valid.filter((el) => !valid.some((other) => other !== el && isAncestorOf(el, other)))
  }

  function collectMainContentBlocks(doc) {
    const scope = findConversationMain(doc) || doc.body || doc
    const rawBlocks = queryAllDeep(scope, CONTENT_BLOCK_SELECTOR).filter(
      (el) => el && !isInsideExcludedUi(el) && !containsComposerOrForm(el) && !shouldSkipElement(el),
    )
    return filterTopLevelNonNested(rawBlocks)
  }

  /**
   * Strategy 5b: ChatGPT AST `[data-start][data-end]` grouping paired with user anchors.
   */
  function extractByAstDataStartGrouping(doc, mainEl, userAnchors, sentPrompt) {
    const scope = mainEl || doc.body || doc
    const startNodes = queryAllDeep(scope, '[data-start]').filter(
      (el) =>
        el &&
        !isInsideExcludedUi(el) &&
        !containsComposerOrForm(el) &&
        !userAnchors.some((ua) => ua === el || isAncestorOf(ua, el) || isAncestorOf(el, ua)),
    )
    if (!startNodes.length) return []

    const topStartNodes = filterTopLevelNonNested(startNodes)
    const assistantContainers = []
    const seen = new Set()

    for (const node of topStartNodes) {
      let cur = node
      // Walk up to the highest enclosing element inside `scope` that does NOT enclose any user anchor or composer
      while (cur.parentNode && cur.parentNode !== scope && cur.parentNode !== doc.body && cur.parentNode !== doc) {
        const parent = cur.parentNode
        if (!isElementNode(parent)) break
        if (isExcludedUiElement(parent) || containsComposerOrForm(parent)) break
        const enclosesUser = userAnchors.some((ua) => ua === parent || isAncestorOf(parent, ua))
        if (enclosesUser) break
        // Stop climbing if parent already has multiple distinct turn-like children where one is another message
        cur = parent
      }
      if (!seen.has(cur)) {
        seen.add(cur)
        assistantContainers.push(cur)
      }
    }

    const dedupedAssistants = filterTopLevelNonNested(assistantContainers)
    const combined = sortElementsInDocumentOrder(
      filterTopLevelNonNested([...userAnchors, ...dedupedAssistants]),
      scope,
    )

    return extractMessagesFromTurnNodes(combined, {
      allowParityFallback: true,
      checkAncestors: true,
      idPrefix: 'ast',
      sentPrompt,
      userAnchors,
    })
  }

  /**
   * Strategy 6 (Silver Bullet): Universal Thread-Sibling Discovery.
   * Walks up from known user anchor(s) inside `<main>` to locate the enclosing thread list
   * whose direct non-composer children represent consecutive conversation turns.
   */
  function extractByThreadSiblingDiscovery(doc, mainEl, userAnchors, sentPrompt) {
    const scope = mainEl || doc.body || doc
    const anchors = userAnchors.length
      ? userAnchors
      : filterTopLevelNonNested(
          queryAllDeep(scope, '[data-start], pre, p').filter(
            (el) => el && !isInsideExcludedUi(el) && !containsComposerOrForm(el),
          ),
        ).slice(0, 1)

    if (!anchors.length) return []

    const primaryAnchor = anchors[0]
    let bestTurns = []
    let cur = primaryAnchor.parentNode

    while (cur && cur !== doc && isElementNode(cur)) {
      const directChildren = getChildNodes(cur).filter(isElementNode)
      const validTurnChildren = directChildren.filter((child) => {
        if (isExcludedUiElement(child) || containsComposerOrForm(child)) return false
        const vis = normalizeCompact(extractVisibleTextFallback(child))
        return vis.length > 0 && !DISCLAIMER_TEXT_RE.test(vis)
      })

      const anchorChild = validTurnChildren.find(
        (child) => child === primaryAnchor || isAncestorOf(child, primaryAnchor),
      )

      if (anchorChild && validTurnChildren.length >= 2) {
        const allAnchorsCovered = anchors.every((ua) => cur === ua || isAncestorOf(cur, ua))
        const candidateMsgs = extractMessagesFromTurnNodes(validTurnChildren, {
          allowParityFallback: true,
          checkAncestors: false,
          idPrefix: 'sibling',
          sentPrompt,
          userAnchors: anchors,
        })

        const hasAssistant = candidateMsgs.some((m) => m.role === 'assistant')
        if (
          candidateMsgs.length > bestTurns.length ||
          (hasAssistant && !bestTurns.some((m) => m.role === 'assistant'))
        ) {
          bestTurns = candidateMsgs
        }

        if (allAnchorsCovered && hasAssistant && candidateMsgs.length >= 2) {
          return candidateMsgs
        }
      }

      if (cur === scope || cur === doc.body) break
      cur = cur.parentNode
    }

    return bestTurns
  }

  function hasAssistantMessage(messages) {
    return Array.isArray(messages) && messages.some((m) => m.role === 'assistant')
  }

  function collectSampleTurnMeta(mainEl, anchorNodes) {
    const sample =
      (anchorNodes && anchorNodes[0]) ||
      (mainEl ? getChildNodes(mainEl).find((n) => isElementNode(n) && !containsComposerOrForm(n)) : null)
    if (!sample) {
      return { sampleTurnTag: '', sampleTurnAttrs: [] }
    }
    return {
      sampleTurnTag: getTagName(sample),
      sampleTurnAttrs: getAttrNames(sample).slice(0, 12),
    }
  }

  // Current ChatGPT groups a prompt, activity and final response in one virtualized turn.
  // Render only message bodies. An editable writing block inside an answer is valid content.
  function extractResponseBodies(mainEl) {
    const messages = []
    for (const el of queryAll(mainEl, '[data-accepted-prompt-id], [data-response-body]')) {
      if (isInsideExcludedUi(el) || isElementHidden(el)) continue
      const userId = getAttr(el, 'data-accepted-prompt-id')
      const body = userId ? queryOne(el, '[data-user-message-bubble]') : el
      if (!body) continue
      const role = userId ? 'user' : 'assistant'
      const content = extractSingleContentBlock(body, role)
      if (!content) continue
      messages.push({ id: userId || getAttr(el, 'data-response-body'), role, content, text: content })
    }
    return messages
  }

  function extractConversationWithDiagnostics(doc, loc, options = {}) {
    const url = String((loc && loc.href) || (doc && doc.URL) || 'https://chatgpt.com/').trim()
    const rawTitle = String((doc && doc.title) || '')
    const sentPrompt = String(options.sentPrompt || '')
    const mainEl = findConversationMain(doc)
    const searchRoots = collectSearchRoots(mainEl || doc)

    const roleNodes = queryAllInRoots(searchRoots, '[data-message-author-role]').filter(
      (el) => !isInsideExcludedUi(el),
    )
    const turnNodes = queryAllInRoots(
      searchRoots,
      '[data-testid^="conversation-turn"], [data-testid*="conversation-turn"], [data-testid*="message-turn"]',
    ).filter((el) => !isInsideExcludedUi(el))
    const dataTurnNodes = queryAllInRoots(
      searchRoots,
      '[data-turn="user"], [data-turn="assistant"], [data-author-role]',
    ).filter((el) => !isInsideExcludedUi(el))
    const selectionIdNodes = queryAllInRoots(searchRoots, '[data-chatgpt-selection-message-id]').filter(
      (el) => !isInsideExcludedUi(el) && !containsComposerOrForm(el),
    )
    const markdownStyleNodes = queryAllInRoots(searchRoots, '[data-markdown-text-style]').filter(
      (el) => !isInsideExcludedUi(el),
    )
    const dataStartNodes = queryAllInRoots(searchRoots, '[data-start]').filter(
      (el) => !isInsideExcludedUi(el),
    )

    let bestMessages = []
    let bestStrategy = 'none'

    const consider = (msgs, strategyName) => {
      if (!Array.isArray(msgs) || msgs.length === 0) return
      if (bestMessages.length === 0) {
        bestMessages = msgs
        bestStrategy = strategyName
        return
      }
      const bestHasAsst = hasAssistantMessage(bestMessages)
      const nextHasAsst = hasAssistantMessage(msgs)
      if (!bestHasAsst && nextHasAsst) {
        bestMessages = msgs
        bestStrategy = strategyName
        return
      }
      if (bestHasAsst === nextHasAsst && msgs.length > bestMessages.length) {
        bestMessages = msgs
        bestStrategy = strategyName
      }
    }

    const isComplete = () => bestStrategy === 'response-bodies' || hasAssistantMessage(bestMessages)

    const responseBodies = extractResponseBodies(mainEl)
    if (responseBodies.length) consider(responseBodies, 'response-bodies')

    // Strategy 1: [data-message-author-role]
    if (!isComplete() && roleNodes.length > 0) {
      consider(
        extractMessagesFromTurnNodes(roleNodes, {
          allowParityFallback: false,
          idPrefix: 'role',
          sentPrompt,
        }),
        'data-message-author-role',
      )
    }

    // Strategy 2: Tag-agnostic [data-testid*="conversation-turn"] / [data-testid*="message-turn"]
    if (!isComplete() && turnNodes.length > 0) {
      consider(
        extractMessagesFromTurnNodes(turnNodes, {
          allowParityFallback: true,
          idPrefix: 'turn',
          sentPrompt,
        }),
        'conversation-turn',
      )
    }

    // Strategy 3: Tag-agnostic [data-turn="user"|"assistant"] or [data-author-role]
    if (!isComplete() && dataTurnNodes.length > 0) {
      consider(
        extractMessagesFromTurnNodes(dataTurnNodes, {
          allowParityFallback: false,
          idPrefix: 'data-turn',
          sentPrompt,
        }),
        'data-turn',
      )
    }

    // Strategy 3b: [data-chatgpt-selection-message-id]
    if (!isComplete() && selectionIdNodes.length > 0) {
      consider(
        extractMessagesFromTurnNodes(selectionIdNodes, {
          allowParityFallback: true,
          checkAncestors: true,
          idPrefix: 'sel-msg',
          sentPrompt,
        }),
        'selection-message-id',
      )
    }

    // Strategy 4: Leaf <article> / <section> containers inside <main>
    if (!isComplete()) {
      const mainTurns = collectMainTurnContainers(doc)
      if (mainTurns.length > 0) {
        consider(
          extractMessagesFromTurnNodes(mainTurns, {
            allowParityFallback: true,
            idPrefix: 'section',
            sentPrompt,
          }),
          'main-sections-articles',
        )
      }
    }

    // Strategy 5: Content blocks inside <main> (including 2026 [data-markdown-text-style], [class*="markdown"], .whitespace-pre-wrap)
    if (!isComplete()) {
      const blocks = collectMainContentBlocks(doc)
      if (blocks.length > 0) {
        consider(
          extractMessagesFromTurnNodes(blocks, {
            allowParityFallback: true,
            checkAncestors: true,
            idPrefix: 'block',
            sentPrompt,
          }),
          'main-content-blocks',
        )
      }
    }

    // Strategy 5b & Strategy 6: ALWAYS run if we still have 0 assistant messages (never stop at user-only!)
    let userAnchors = null
    if (!isComplete()) {
      userAnchors = findUserAnchorElements(doc, mainEl, sentPrompt)

      if (dataStartNodes.length > 0) {
        consider(
          extractByAstDataStartGrouping(doc, mainEl, userAnchors, sentPrompt),
          'ast-data-start-grouping',
        )
      }

      if (!isComplete()) {
        consider(
          extractByThreadSiblingDiscovery(doc, mainEl, userAnchors, sentPrompt),
          'thread-sibling-discovery',
        )
      }
    }

    const firstUser = bestMessages.find((m) => m.role === 'user') || bestMessages[0]
    const title = cleanDocumentTitle(rawTitle, firstUser ? firstUser.content : '')
    const conversationId = parseConversationIdFromUrl(url, title)
    const model = extractModelName(doc, roleNodes)
    const userCount = bestMessages.filter((m) => m.role === 'user').length
    const assistantCount = bestMessages.filter((m) => m.role === 'assistant').length
    const sampleMeta = collectSampleTurnMeta(mainEl, userAnchors || turnNodes || roleNodes)

    const pendingWritingBodies = queryAll(mainEl, '[data-response-body]').filter((body) =>
      queryAll(body, '[data-client-defined-widget="writing_block"]').some((widget) => {
        const block = queryOne(widget, '[data-markdown-copy="rich-block"]')
        return !getAttr(block, 'data-markdown-copy-text') &&
          !extractRawText(queryOne(block, '[data-markdown-copy-content]')).trim()
      }),
    ).map((body) => getAttr(body, 'data-response-body'))

    const diagnostics = {
      version: EXTRACTOR_VERSION,
      strategy: bestStrategy,
      pendingWritingBodies,
      messageCount: bestMessages.length,
      userCount,
      assistantCount,
      roleNodes: roleNodes.length,
      turnNodes: turnNodes.length,
      dataTurnNodes: dataTurnNodes.length,
      selectionIdNodes: selectionIdNodes.length,
      markdownStyleNodes: markdownStyleNodes.length,
      dataStartNodes: dataStartNodes.length,
      articles: queryAllInRoots(searchRoots, 'article').length,
      sections: queryAllInRoots(searchRoots, 'section').length,
      markdownNodes: queryAllInRoots(searchRoots, '.markdown, .prose, [class*="markdown"], [class*="prose"]').length,
      userBubbleNodes: queryAllInRoots(searchRoots, '.user-message-bubble-color').length,
      whitespaceNodes: queryAllInRoots(searchRoots, '.whitespace-pre-wrap').length,
      mainChildCount: mainEl ? getChildNodes(mainEl).filter(isElementNode).length : 0,
      mainTextLen: mainEl ? extractRawText(mainEl).trim().length : 0,
      sampleTurnTag: sampleMeta.sampleTurnTag,
      sampleTurnAttrs: sampleMeta.sampleTurnAttrs,
    }

    const conversation = {
      conversationId,
      url,
      title,
      model: model || undefined,
      updatedAt: new Date().toISOString(),
      source: 'chatgpt-web-extension',
      messages: bestMessages,
    }

    return { conversation, diagnostics }
  }

  function extractConversationFromDocument(doc, loc, options = {}) {
    return extractConversationWithDiagnostics(doc, loc, options).conversation
  }

  async function extractConversationForSync(doc, loc) {
    const url = loc.href
    const deadline = Date.now() + 20_000
    let userOnlySince = null
    for (;;) {
      if (loc.href !== url) throw new Error('当前会话已切换，请重新同步。')
      const check = detectHumanIntervention(doc, loc)
      if (check.required) throw new Error(check.reason)
      const result = extractConversationWithDiagnostics(doc, loc)
      // History hydration can paint the user bubble before the saved reply.
      // Allow a slow initial page load, then only a short grace period for a user-only turn.
      const { userCount, assistantCount, pendingWritingBodies } = result.diagnostics
      if (pendingWritingBodies.length) {
        if (Date.now() >= deadline) throw new Error('回复中的写作块仍在加载，请待正文显示后重新同步。')
      } else {
        if (assistantCount || Date.now() >= deadline || !/\/c\//.test(loc.pathname)) return result
        if (userCount) userOnlySince ??= Date.now()
        if (userOnlySince !== null && Date.now() - userOnlySince >= 2500) return result
      }
      await sleep(200)
    }
  }

  // --- Strategy 7: Live Pre-Send vs Post-Send DOM Diff Helpers (Pure & Testable) ---

  function collectNonComposerTurnCandidates(doc) {
    const scope = findConversationMain(doc) || doc.body || doc
    const candidates = []

    const walk = (container, depth) => {
      if (!container || depth > 8) return
      const children = getChildNodes(container).filter(isElementNode)
      for (const ch of children) {
        if (isExcludedUiElement(ch)) continue
        if (containsComposerOrForm(ch)) {
          walk(ch, depth + 1)
          continue
        }
        const vis = normalizeCompact(extractVisibleTextFallback(ch))
        if (!vis) continue
        // If this node is a high-level thread wrapper containing multiple non-empty children, descend one level
        const nonEmptyKids = getChildNodes(ch).filter(
          (k) => isElementNode(k) && !isExcludedUiElement(k) && !containsComposerOrForm(k) && normalizeCompact(extractVisibleTextFallback(k)).length > 0,
        )
        if (nonEmptyKids.length >= 2 && depth < 4 && !queryOne(ch, 'p, pre, ul, ol, table') && getTagName(ch) === 'div') {
          walk(ch, depth + 1)
        } else {
          candidates.push(ch)
        }
      }
    }

    walk(scope, 0)
    return filterTopLevelNonNested(candidates)
  }

  function snapshotMainNonComposerBlocks(doc) {
    const set = new Set()
    for (const el of collectNonComposerTurnCandidates(doc)) {
      const txt = normalizeCompact(extractVisibleTextFallback(el))
      if (txt) set.add(txt)
    }
    return set
  }

  function extractLiveReplyProgress(doc, loc, baseline = {}) {
    const sentPrompt = String(baseline.prompt || '')
    const beforeAssistantCount = Number(baseline.beforeAssistantCount) || 0
    const beforeLastAssistantText = String(baseline.beforeLastAssistantText || '')
    const sawStopButton = Boolean(baseline.sawStopButton)
    const beforeBlockTexts = baseline.beforeBlockTexts instanceof Set ? baseline.beforeBlockTexts : new Set()

    const { conversation: conv, diagnostics } = extractConversationWithDiagnostics(doc, loc, { sentPrompt })
    if (diagnostics.strategy === 'response-bodies') {
      const lastUser = conv.messages.findLastIndex((m) => m.role === 'user')
      const user = conv.messages[lastUser]
      const reply = conv.messages.slice(lastUser + 1).findLast((m) => m.role === 'assistant')
      const matchesSend = user && user.id !== baseline.beforeUserId &&
        normalizeCompact(user.content) === normalizeCompact(sentPrompt)
      return {
        conv,
        replyText: matchesSend && reply ? reply.content : '',
        pendingContent: diagnostics.pendingWritingBodies.includes(reply?.id),
        source: 'response-bodies',
      }
    }
    const assistants = conv.messages.filter((m) => m.role === 'assistant')

    let currentReply = ''
    let source = 'none'

    if (assistants.length > beforeAssistantCount) {
      currentReply = assistants[assistants.length - 1].content
      source = 'extracted'
    } else if (
      assistants.length > 0 &&
      assistants.length === beforeAssistantCount &&
      sawStopButton &&
      assistants[assistants.length - 1].content !== beforeLastAssistantText
    ) {
      currentReply = assistants[assistants.length - 1].content
      source = 'extracted-updated'
    }

    // Strategy 7 fallback: scan <main> for newly appeared non-prompt DOM blocks after Send
    if (!currentReply) {
      const promptCompact = normalizeCompact(sentPrompt)
      const candidates = collectNonComposerTurnCandidates(doc)
      const novelMarkdowns = []

      for (const el of candidates) {
        const compactVis = normalizeCompact(extractVisibleTextFallback(el))
        if (!compactVis) continue
        if (beforeBlockTexts.has(compactVis)) continue
        if (promptCompact && compactVis === promptCompact) continue
        if (THINKING_PLACEHOLDER_RE.test(compactVis) || DISCLAIMER_TEXT_RE.test(compactVis)) continue

        const md = extractMessageMarkdown(el, 'assistant')
        if (!md) continue
        const mdCompact = normalizeCompact(md)
        if (promptCompact && mdCompact === promptCompact) continue
        if (THINKING_PLACEHOLDER_RE.test(mdCompact) || DISCLAIMER_TEXT_RE.test(mdCompact)) continue
        novelMarkdowns.push(md)
      }

      if (novelMarkdowns.length > 0) {
        currentReply = novelMarkdowns[novelMarkdowns.length - 1]
        source = 'dom-diff'
      }
    }

    if (currentReply && THINKING_PLACEHOLDER_RE.test(normalizeCompact(currentReply))) {
      return { conv, replyText: '', source: 'placeholder' }
    }

    return { conv, replyText: currentReply, source }
  }

  // --- Bidirectional DOM Prompt Sender & Live Stream Observer (Browser Runtime Only) ---

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  function emitStreamEvent(payload) {
    try {
      const port = root.__UAW_KEEPALIVE_PORT__
      if (port) {
        try {
          port.postMessage({ type: 'UAW_STREAM_EVENT', payload })
          return
        } catch {
          // fall back to sendMessage
        }
      }
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({ type: 'UAW_STREAM_EVENT', payload }, () => {
          void (chrome.runtime && chrome.runtime.lastError)
        })
      }
    } catch {
      // ignore runtime disconnect errors
    }
  }

  function fillComposerElement(composer, promptText) {
    const text = String(promptText || '')
    const tag = getTagName(composer)

    if (tag === 'textarea') {
      const setter =
        typeof HTMLTextAreaElement !== 'undefined' &&
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      if (setter) {
        setter.call(composer, text)
      } else {
        composer.value = text
      }
      composer.focus()
      composer.dispatchEvent(new Event('input', { bubbles: true }))
      composer.dispatchEvent(new Event('change', { bubbles: true }))
      return
    }

    composer.focus()
    // ProseMirror observes DOM edits asynchronously. Replace the draft in one mutation
    // and let the editor reconcile it before testing the send button on the next tick.
    const paragraphs = text.replace(/\r\n/g, '\n').split('\n').map((line) => {
      const p = document.createElement('p')
      if (line) p.textContent = line
      else p.appendChild(document.createElement('br'))
      return p
    })
    composer.replaceChildren(...paragraphs)
    composer.dispatchEvent(new InputEvent('input', {
      bubbles: true, inputType: 'insertText', data: text,
    }))
  }

  function clearActiveRun() {
    const active = root.__UAW_ACTIVE_STREAM_RUN__
    if (!active) return
    active.cancelled = true
    if (active.observer) {
      try {
        active.observer.disconnect()
      } catch {}
    }
    if (active.pollTimer) clearInterval(active.pollTimer)
    if (active.hardTimer) clearTimeout(active.hardTimer)
    if (active.throttleTimer) clearTimeout(active.throttleTimer)
    root.__UAW_ACTIVE_STREAM_RUN__ = null
  }

  async function runSendPromptInPage({ commandId, sessionId, prompt }) {
    clearActiveRun()

    const runState = {
      commandId,
      sessionId,
      cancelled: false,
      lastText: '',
      observer: null,
      pollTimer: null,
      hardTimer: null,
      throttleTimer: null,
    }
    root.__UAW_ACTIVE_STREAM_RUN__ = runState

    // 1. Strict human-intervention check FIRST (never attempt to bypass!)
    const initialCheck = detectHumanIntervention(document, window.location)
    if (initialCheck.required) {
      clearActiveRun()
      emitStreamEvent({
        commandId,
        sessionId,
        event: 'human_required',
        code: 'HUMAN_INTERVENTION_REQUIRED',
        error: initialCheck.reason,
        url: window.location.href,
      })
      return
    }

    // A new background tab can reach tabs.onUpdated(complete) before the editor hydrates.
    let composer = null
    const composerDeadline = Date.now() + 30_000
    while (Date.now() < composerDeadline) {
      if (runState.cancelled) return
      const check = detectHumanIntervention(document, window.location)
      if (check.required) {
        clearActiveRun()
        emitStreamEvent({
          commandId,
          sessionId,
          event: 'human_required',
          code: 'HUMAN_INTERVENTION_REQUIRED',
          error: check.reason,
          url: window.location.href,
        })
        return
      }
      composer = findComposerElement(document)
      if (composer) break
      await sleep(200)
    }

    if (!composer) {
      const check = detectHumanIntervention(document, window.location)
      clearActiveRun()
      if (check.required) {
        emitStreamEvent({
          commandId,
          sessionId,
          event: 'human_required',
          code: 'HUMAN_INTERVENTION_REQUIRED',
          error: check.reason,
          url: window.location.href,
        })
      } else {
        emitStreamEvent({
          commandId,
          sessionId,
          event: 'failed',
          code: 'COMPOSER_NOT_FOUND',
          error: '未在 ChatGPT 网页找到输入框，请确认页面已加载且处于已登录状态。',
          url: window.location.href,
        })
      }
      return
    }

    // 3. Record pre-send conversation & DOM block baseline
    const activeApi = root.__UAW_CHATGPT_EXTRACTOR__
    const beforeConv = activeApi.extractConversationFromDocument(document, window.location)
    const beforeAssistants = beforeConv.messages.filter((m) => m.role === 'assistant')
    const baseline = {
      prompt: String(prompt || ''),
      beforeAssistantCount: beforeAssistants.length,
      beforeUserId: beforeConv.messages.findLast((m) => m.role === 'user')?.id,
      beforeLastAssistantText: beforeAssistants.length
        ? beforeAssistants[beforeAssistants.length - 1].content
        : '',
      beforeBlockTexts: activeApi.snapshotMainNonComposerBlocks(document),
      sawStopButton: false,
    }

    // Wait for a committed editor update before activating the send action in the same form.
    // A restored homepage draft can already have an enabled send button before our input lands.
    const expectedPrompt = normalizeCompact(prompt)
    let filledComposer = null
    let clickedSend = false
    const enterFallbackAt = Date.now() + 2000
    const sendDeadline = enterFallbackAt + 2000
    while (!clickedSend && Date.now() < sendDeadline) {
      if (runState.cancelled) return
      const check = detectHumanIntervention(document, window.location)
      if (check.required) {
        clearActiveRun()
        emitStreamEvent({
          commandId, sessionId, event: 'human_required', code: 'HUMAN_INTERVENTION_REQUIRED',
          error: check.reason, url: window.location.href,
        })
        return
      }
      composer = findComposerElement(document)
      if (composer) {
        const value = getTagName(composer) === 'textarea' ? composer.value : composer.innerText
        if (normalizeCompact(value) !== expectedPrompt) {
          if (composer !== filledComposer) {
            fillComposerElement(composer, prompt)
            filledComposer = composer
          }
        } else {
          const sendBtn = findSendButton(composer.closest?.('form') || document)
          if (sendBtn) {
            sendBtn.click()
            clickedSend = true
          } else if (Date.now() >= enterFallbackAt) {
            composer.focus()
            composer.dispatchEvent(new KeyboardEvent('keydown', {
              key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
            }))
            clickedSend = true
          }
          if (clickedSend) break
        }
      }
      await sleep(120)
    }
    if (runState.cancelled) return
    if (!clickedSend) {
      clearActiveRun()
      emitStreamEvent({
        commandId, sessionId, event: 'failed', code: 'SEND_NOT_READY',
        error: 'ChatGPT 输入框未确认待发送的内容或发送按钮未就绪。',
        url: window.location.href,
      })
      return
    }

    // 6. Emit started
    emitStreamEvent({
      commandId,
      sessionId,
      event: 'started',
      url: window.location.href,
    })

    // 7. Live streaming observer
    let lastChangeAt = Date.now()
    let sawResponse = false

    const finishWith = (payload) => {
      if (runState.cancelled) return
      clearActiveRun()
      emitStreamEvent(payload)
    }

    const inspectProgress = () => {
      if (runState.cancelled) return

      const check = detectHumanIntervention(document, window.location)
      if (check.required) {
        finishWith({
          commandId,
          sessionId,
          event: 'human_required',
          code: 'HUMAN_INTERVENTION_REQUIRED',
          error: check.reason,
          text: runState.lastText,
          url: window.location.href,
        })
        return
      }

      const stopBtn = findStopButton(document)
      if (stopBtn) baseline.sawStopButton = true

      const { conv, replyText, pendingContent } = activeApi.extractLiveReplyProgress(
        document,
        window.location,
        baseline,
      )

      if (replyText) {
        sawResponse = true
        if (replyText !== runState.lastText) {
          const delta =
            runState.lastText && replyText.startsWith(runState.lastText)
              ? replyText.slice(runState.lastText.length)
              : undefined
          runState.lastText = replyText
          lastChangeAt = Date.now()
          emitStreamEvent({
            commandId,
            sessionId,
            event: 'delta',
            text: replyText,
            delta,
            url: window.location.href,
            conversationId: conv.conversationId,
            title: conv.title,
            model: conv.model,
          })
        }
      }

      if (!stopBtn && !pendingContent && sawResponse && runState.lastText.length > 0) {
        const quietMs = Date.now() - lastChangeAt
        if (quietMs >= STREAM_QUIET_COMPLETE_MS) {
          const finalProgress = activeApi.extractLiveReplyProgress(
            document,
            window.location,
            baseline,
          )
          const finalConv = finalProgress.conv
          const finalText = finalProgress.replyText || runState.lastText
          const finalMessages = Array.isArray(finalConv.messages) ? finalConv.messages.slice() : []
          const hasFinalAssistant = finalMessages.some(
            (m) => m.role === 'assistant' && m.content === finalText,
          )
          if (!hasFinalAssistant && finalText) {
            finalMessages.push({
              id: `live-assistant-${Date.now()}`,
              role: 'assistant',
              content: finalText,
              text: finalText,
            })
          }
          finishWith({
            commandId,
            sessionId,
            event: 'completed',
            text: finalText,
            url: window.location.href,
            conversationId: finalConv.conversationId,
            title: finalConv.title,
            model: finalConv.model,
            messages: finalMessages,
          })
        }
      }
    }

    const scheduleInspect = () => {
      if (runState.cancelled || runState.throttleTimer) return
      runState.throttleTimer = setTimeout(() => {
        runState.throttleTimer = null
        inspectProgress()
      }, 120)
    }

    if (typeof MutationObserver === 'function') {
      const target = queryOne(document, 'main') || document.body
      if (target) {
        runState.observer = new MutationObserver(() => scheduleInspect())
        runState.observer.observe(target, {
          childList: true,
          subtree: true,
          characterData: true,
        })
      }
    }

    runState.pollTimer = setInterval(inspectProgress, 250)
    runState.hardTimer = setTimeout(() => {
      finishWith({
        commandId,
        sessionId,
        event: 'failed',
        code: 'STREAM_TIMEOUT',
        error: '等待 ChatGPT 网页回复超时（170s），请切回 Chrome 标签页查看生成状态。',
        text: runState.lastText,
        url: window.location.href,
      })
    }, STREAM_HARD_TIMEOUT_MS)
  }

  function handleStopGenerationInPage({ commandId, sessionId }) {
    const active = root.__UAW_ACTIVE_STREAM_RUN__
    const lastText = active ? active.lastText : ''
    const resolvedCommandId = commandId || (active ? active.commandId : '')
    const resolvedSessionId = sessionId || (active ? active.sessionId : '')

    const stopBtn = findStopButton(document)
    if (stopBtn) {
      try {
        stopBtn.click()
      } catch {}
    }

    clearActiveRun()
    if (resolvedCommandId || resolvedSessionId) {
      emitStreamEvent({
        commandId: resolvedCommandId,
        sessionId: resolvedSessionId,
        event: 'aborted',
        text: lastText,
        url: window.location.href,
      })
    }
  }

  function connectKeepAlivePort() {
    if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.connect !== 'function') {
      return
    }
    if (root.__UAW_KEEPALIVE_PORT__) return

    let keepAliveTimer = null
    try {
      const port = chrome.runtime.connect({ name: 'uaw-chatgpt-tab' })
      root.__UAW_KEEPALIVE_PORT__ = port

      keepAliveTimer = setInterval(() => {
        try {
          port.postMessage({ type: 'UAW_KEEPALIVE', url: window.location.href })
        } catch {
          clearInterval(keepAliveTimer)
        }
      }, 25_000)

      port.onDisconnect.addListener(() => {
        if (keepAliveTimer) clearInterval(keepAliveTimer)
        if (root.__UAW_KEEPALIVE_PORT__ === port) {
          root.__UAW_KEEPALIVE_PORT__ = null
        }
        if (chrome.runtime && chrome.runtime.id) {
          setTimeout(() => connectKeepAlivePort(), 3000)
        }
      })
    } catch {
      if (keepAliveTimer) clearInterval(keepAliveTimer)
    }
  }

  function detectDarkMode() {
    try {
      const rootEl = document.documentElement
      if (rootEl && rootEl.classList && rootEl.classList.contains('dark')) return true
      if (rootEl && rootEl.getAttribute('data-theme') === 'dark') return true
      return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
    } catch {
      return false
    }
  }

  function mountFloatingSyncPill() {
    if (!document.body || document.getElementById(PILL_HOST_ID)) return

    const host = document.createElement('div')
    host.id = PILL_HOST_ID
    host.style.cssText =
      'position:fixed;right:20px;bottom:20px;z-index:2147483000;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;'

    const shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host
    const style = document.createElement('style')
    style.textContent = `
      .uaw-wrap {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 8px;
      }
      .uaw-toast {
        max-width: 300px;
        padding: 7px 12px;
        border-radius: 10px;
        font-size: 12px;
        line-height: 1.4;
        font-weight: 500;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22);
        opacity: 0;
        transform: translateY(6px);
        transition: opacity 0.18s ease, transform 0.18s ease;
        pointer-events: none;
        background: #141820;
        color: #f3f6fc;
        border: 1px solid rgba(255, 255, 255, 0.12);
      }
      .uaw-toast.is-visible {
        opacity: 1;
        transform: translateY(0);
      }
      .uaw-toast.is-ok {
        background: #0d2b22;
        color: #b6f5dc;
        border-color: rgba(16, 185, 129, 0.42);
      }
      .uaw-toast.is-err {
        background: #2f1419;
        color: #fecdd3;
        border-color: rgba(244, 63, 94, 0.45);
      }
      .uaw-pill {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 7px;
        height: 34px;
        padding: 0 13px;
        border-radius: 999px;
        border: 1px solid rgba(15, 23, 42, 0.14);
        background: rgba(255, 255, 255, 0.92);
        color: #111827;
        font-size: 12.5px;
        font-weight: 600;
        letter-spacing: 0.01em;
        cursor: pointer;
        box-shadow: 0 4px 16px rgba(15, 23, 42, 0.14);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        opacity: 0.86;
        transition: opacity 0.15s ease, transform 0.15s ease, border-color 0.15s ease, background 0.15s ease;
      }
      .uaw-pill:hover {
        opacity: 1;
        transform: translateY(-1px);
        border-color: rgba(16, 163, 127, 0.55);
      }
      .uaw-pill:active {
        transform: translateY(0);
      }
      .uaw-pill[disabled] {
        opacity: 0.72;
        cursor: wait;
      }
      .uaw-pill.is-dark {
        background: rgba(22, 26, 34, 0.9);
        color: #eef2f8;
        border-color: rgba(255, 255, 255, 0.16);
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.36);
      }
      .uaw-dot {
        width: 8px;
        height: 8px;
        border-radius: 999px;
        background: #10a37f;
        box-shadow: 0 0 0 2px rgba(16, 163, 127, 0.22);
        flex-shrink: 0;
      }
      .uaw-pill.is-busy .uaw-dot {
        background: #f59e0b;
      }
    `

    const wrap = document.createElement('div')
    wrap.className = 'uaw-wrap'

    const toast = document.createElement('div')
    toast.className = 'uaw-toast'
    toast.setAttribute('role', 'status')
    toast.setAttribute('aria-live', 'polite')

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `uaw-pill${detectDarkMode() ? ' is-dark' : ''}`
    btn.title = '提取当前 ChatGPT 网页对话并同步到本地 UAW'

    const dot = document.createElement('span')
    dot.className = 'uaw-dot'
    const label = document.createElement('span')
    label.textContent = '同步到 UAW'
    btn.appendChild(dot)
    btn.appendChild(label)

    wrap.appendChild(toast)
    wrap.appendChild(btn)
    shadow.appendChild(style)
    shadow.appendChild(wrap)
    document.body.appendChild(host)

    let toastTimer = null
    function showToast(message, kind = 'ok', durationMs = 3600) {
      if (toastTimer) clearTimeout(toastTimer)
      toast.textContent = message
      toast.className = `uaw-toast is-visible ${kind === 'err' ? 'is-err' : 'is-ok'}`
      toastTimer = setTimeout(() => {
        toast.className = 'uaw-toast'
      }, durationMs)
    }

    btn.addEventListener('click', async () => {
      if (btn.disabled) return
      btn.className = `uaw-pill${detectDarkMode() ? ' is-dark' : ''} is-busy`
      btn.disabled = true
      label.textContent = '同步中…'

      try {
        const activeApi = root.__UAW_CHATGPT_EXTRACTOR__
        const { conversation, diagnostics } = await activeApi.extractConversationForSync(document, window.location)
        if (!conversation.messages.length) {
          btn.disabled = false
          btn.className = `uaw-pill${detectDarkMode() ? ' is-dark' : ''}`
          label.textContent = '同步到 UAW'
          showToast(
            `当前页面未检测到可同步的对话消息（turns=${diagnostics.turnNodes}, md=${diagnostics.markdownNodes}）`,
            'err',
            4800,
          )
          return
        }

        chrome.runtime.sendMessage(
          { type: 'UAW_SYNC_CONVERSATION', conversation },
          (response) => {
            btn.disabled = false
            btn.className = `uaw-pill${detectDarkMode() ? ' is-dark' : ''}`
            label.textContent = '同步到 UAW'

            if (chrome.runtime.lastError) {
              showToast(`扩展通信失败：${chrome.runtime.lastError.message}`, 'err', 4500)
              return
            }
            if (!response || !response.ok) {
              showToast(
                (response && response.error) || '同步失败，请点击扩展图标检查连接配置',
                'err',
                4800,
              )
              return
            }
            const count = conversation.messages.length
            showToast(`✓ 已同步 ${count} 条消息`, 'ok', 3600)
          },
        )
      } catch (err) {
        btn.disabled = false
        btn.className = `uaw-pill${detectDarkMode() ? ' is-dark' : ''}`
        label.textContent = '同步到 UAW'
        showToast(`提取失败：${err && err.message ? err.message : String(err)}`, 'err', 4500)
      }
    })
  }

  function bootstrapContentScript() {
    if (!root.__UAW_MESSAGE_LISTENER_ATTACHED__) {
      root.__UAW_MESSAGE_LISTENER_ATTACHED__ = true
      chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (!message || typeof message.type !== 'string') return false
        const activeApi = root.__UAW_CHATGPT_EXTRACTOR__

        if (message.type === 'UAW_PING') {
          sendResponse({ ok: true, version: activeApi.version })
          return true
        }

        if (message.type === 'UAW_EXTRACT_CHAT') {
          activeApi.extractConversationForSync(document, window.location).then(
            (result) => sendResponse({ ok: true, ...result }),
            (err) => sendResponse({ ok: false, error: err.message || String(err) }),
          )
          return true
        }

        if (message.type === 'UAW_SEND_PROMPT') {
          try {
            void activeApi.runSendPromptInPage({
              commandId: String(message.commandId || ''),
              sessionId: String(message.sessionId || ''),
              prompt: String(message.prompt || ''),
            }).catch((err) => {
              if (root.__UAW_ACTIVE_STREAM_RUN__?.commandId !== message.commandId) return
              clearActiveRun()
              emitStreamEvent({
                commandId: message.commandId, sessionId: message.sessionId, event: 'failed',
                code: 'PAGE_SEND_FAILED', error: String(err?.message || err), url: window.location.href,
              })
            })
            sendResponse({ ok: true, accepted: true })
          } catch (err) {
            sendResponse({
              ok: false,
              error: err && err.message ? err.message : String(err),
            })
          }
          return true
        }

        if (message.type === 'UAW_STOP_GENERATION') {
          try {
            activeApi.handleStopGenerationInPage({
              commandId: String(message.commandId || ''),
              sessionId: String(message.sessionId || ''),
            })
            sendResponse({ ok: true })
          } catch (err) {
            sendResponse({
              ok: false,
              error: err && err.message ? err.message : String(err),
            })
          }
          return true
        }

        return false
      })
    }

    connectKeepAlivePort()

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => mountFloatingSyncPill(), { once: true })
    } else {
      mountFloatingSyncPill()
    }
  }

  const api = {
    version: EXTRACTOR_VERSION,
    hashString,
    parseConversationIdFromUrl,
    cleanDocumentTitle,
    extractModelName,
    inferRoleFromElement,
    shouldSkipElement,
    findComposerElement,
    findSendButton,
    findStopButton,
    detectHumanIntervention,
    htmlNodeToMarkdown,
    normalizeMarkdownOutput,
    extractMessageMarkdown,
    extractConversationFromDocument,
    extractConversationWithDiagnostics,
    extractConversationForSync,
    snapshotMainNonComposerBlocks,
    extractLiveReplyProgress,
    runSendPromptInPage,
    handleStopGenerationInPage,
  }

  if (root && typeof root === 'object') {
    root.__UAW_CHATGPT_EXTRACTOR__ = api
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api
  }
  if (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof chrome !== 'undefined' &&
    chrome.runtime &&
    chrome.runtime.onMessage
  ) {
    bootstrapContentScript()
  }
})(typeof globalThis !== 'undefined' ? globalThis : this)
