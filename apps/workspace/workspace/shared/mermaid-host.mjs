/**
 * Shared Mermaid Placeholder, Hydration Hook & Interactive Zoom/Pan Lightbox (`workspace/shared/`).
 *
 * Keeps `client.js` lightweight: zero bytes of `mermaid` or `elkjs` are imported here.
 * Both `workspace/shared/markdown.jsx` (`.lw-md`) and `workspace/agents/uaw-markdown.jsx`
 * (`.uaw-md`) reuse this single helper so diagrams behave identically across surveys,
 * library notes, journals, mail, clips, inspector previews, and all three chat surfaces.
 */

import { useEffect } from 'react'
import { isImeComposingEvent } from './ime-guard.mjs'
import { loadLazyChunk } from './lazy-chunk.mjs'

const MERMAID_LANG_RE = /^(?:mermaid|mmd)$/i
const MAX_SVG_CACHE = 48
const LIGHTBOX_ZOOM_MIN = 0.2
const LIGHTBOX_ZOOM_MAX = 4
const LIGHTBOX_ZOOM_STEP = 0.25
const LIGHTBOX_PAN_KEY_STEP = 80
const FIT_HINT_THRESHOLD = 0.85

const _svgCache = new Map()
const _themeSubscribers = new Set()
let _themeObserver = null
let _activeLightbox = null

export function isMermaidLanguage(lang) {
  return MERMAID_LANG_RE.test(String(lang || '').trim())
}

/**
 * Determine whether a fenced code block token is closed in the raw Markdown source.
 * Used during streaming so an incomplete diagram waits calmly as source code instead
 * of flickering syntax errors on every appended token.
 */
export function isFenceClosed(rawSource, tokens, index) {
  const token = tokens?.[index]
  if (!token || token.type !== 'fence') return true
  if (typeof rawSource !== 'string' || !token.map) return true
  const lines = rawSource.split(/\r?\n/)
  const endLine = token.map[1]
  const markup = String(token.markup || '```')
  const markerChar = markup[0]
  const minLen = markup.length
  const closeIdx = endLine - 1
  if (closeIdx < 0 || closeIdx >= lines.length) return false
  // Strip optional blockquote prefixes (`> `) when fences sit inside quotes.
  const line = lines[closeIdx].replace(/^(?:\s*>\s*)+/, '')
  const trimmed = line.trim()
  if (trimmed.length < minLen) return false
  for (let k = 0; k < trimmed.length; k += 1) {
    if (trimmed[k] !== markerChar) return false
  }
  return true
}

/**
 * Emit deterministic, accessible placeholder HTML for a Mermaid fence.
 * The raw source stays visible until the lazy SVG chunk finishes rendering,
 * guaranteeing readable fallback in SSR/tests, streaming, and parse errors.
 */
export function renderMermaidPlaceholderHtml(rawCode, { escapeHtml, lang = 'mermaid', pending = false } = {}) {
  const esc =
    typeof escapeHtml === 'function'
      ? escapeHtml
      : (s) =>
          String(s ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
  const raw = String(rawCode || '')
  const encoded = encodeURIComponent(raw)
  const label = String(lang || 'mermaid').trim() || 'mermaid'
  const statusText = pending ? '生成中…' : '正在准备图表…'
  const initialState = pending ? 'streaming' : 'idle'

  return (
    `<div class="siling-mermaid-block" data-lang="${esc(label)}" data-mermaid-source="${encoded}" ` +
    `data-mermaid-state="${initialState}" data-mermaid-view="diagram" data-mermaid-fit="fit">` +
    `<div class="siling-mermaid-head">` +
    `<div class="siling-mermaid-title">` +
    `<span class="siling-mermaid-lang">${esc(label)}</span>` +
    `<span class="siling-mermaid-status">${esc(statusText)}</span>` +
    `</div>` +
    `<div class="siling-mermaid-actions">` +
    `<div class="siling-mermaid-seg" role="group" aria-label="图表视图切换">` +
    `<button type="button" class="siling-mermaid-btn is-active" data-mermaid-mode="diagram" aria-pressed="true">图表</button>` +
    `<button type="button" class="siling-mermaid-btn" data-mermaid-mode="source" aria-pressed="false">源码</button>` +
    `</div>` +
    `<button type="button" class="siling-mermaid-btn" data-mermaid-fit-toggle="1" title="按 100% 原大尺寸滚动查看" hidden>原大</button>` +
    `<button type="button" class="siling-mermaid-btn" data-mermaid-expand="1" title="放大查看" disabled>放大</button>` +
    `<button type="button" class="siling-mermaid-btn" data-mermaid-copy="1" title="复制源码">复制</button>` +
    `</div>` +
    `</div>` +
    `<div class="siling-mermaid-error" hidden>` +
    `<span class="siling-mermaid-error-text"></span>` +
    `<button type="button" class="siling-mermaid-btn siling-mermaid-retry" data-mermaid-retry="1" hidden>重试</button>` +
    `</div>` +
    `<div class="siling-mermaid-stage" title="双击放大查看" hidden></div>` +
    `<pre class="siling-mermaid-source"><code>${esc(raw)}</code></pre>` +
    `</div>`
  )
}

function readThemeState() {
  if (typeof document === 'undefined') return { isDark: false, accent: 'crimson', key: 'l:crimson' }
  const isDark =
    Boolean(document.body?.hasAttribute('data-ds-dark-theme')) ||
    document.documentElement?.getAttribute('data-theme') === 'dark'
  const accent = document.documentElement?.getAttribute('data-siling-accent') === 'blue' ? 'blue' : 'crimson'
  return { isDark, accent, key: `${isDark ? 'd' : 'l'}:${accent}` }
}

function subscribeTheme(cb) {
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return () => {}
  _themeSubscribers.add(cb)
  if (!_themeObserver) {
    let lastKey = readThemeState().key
    _themeObserver = new MutationObserver(() => {
      const next = readThemeState()
      if (next.key === lastKey) return
      lastKey = next.key
      for (const fn of _themeSubscribers) {
        try {
          fn(next)
        } catch {}
      }
    })
    if (document.documentElement) {
      _themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-siling-accent'],
      })
    }
    if (document.body) {
      _themeObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ['data-ds-dark-theme'],
      })
    }
  }
  return () => {
    _themeSubscribers.delete(cb)
    if (_themeSubscribers.size === 0 && _themeObserver) {
      _themeObserver.disconnect()
      _themeObserver = null
    }
  }
}

function getCachedSvg(cacheKey) {
  const hit = _svgCache.get(cacheKey)
  if (hit === undefined) return undefined
  _svgCache.delete(cacheKey)
  _svgCache.set(cacheKey, hit)
  return hit
}

function setCachedSvg(cacheKey, svg) {
  _svgCache.set(cacheKey, svg)
  while (_svgCache.size > MAX_SVG_CACHE) {
    const oldest = _svgCache.keys().next().value
    if (oldest === undefined) break
    _svgCache.delete(oldest)
  }
}

function parseSvgIntrinsicSize(svgEl) {
  if (!svgEl) return null
  const vb = svgEl.getAttribute('viewBox')
  if (vb) {
    const parts = vb
      .trim()
      .split(/[\s,]+/)
      .map(Number)
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2] > 0 && parts[3] > 0) {
      return { width: parts[2], height: parts[3] }
    }
  }
  const w = parseFloat(svgEl.getAttribute('width') || '')
  const h = parseFloat(svgEl.getAttribute('height') || '')
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return { width: w, height: h }
  }
  return null
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Rewrite the root Mermaid SVG ID prefix inside cloned markup so a portaled
 * lightbox instance never collides with inline SVG `<style>` or `<marker>` IDs
 * while still inheriting all `mermaid.css` light/dark styling rules.
 */
function namespaceSvgIds(svgMarkup, suffix = 'lb') {
  const m = /<svg\b[^>]*\bid="([^"]+)"/.exec(svgMarkup)
  if (!m?.[1]) return svgMarkup
  const origId = m[1]
  const nextId = `${origId}-${suffix}`
  const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(origId)}(?![0-9])`, 'g')
  return svgMarkup.replace(re, nextId)
}

function readInlinePadding(stageEl) {
  if (!stageEl || typeof getComputedStyle !== 'function') return { x: 32, y: 36 }
  const cs = getComputedStyle(stageEl)
  const x = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
  const y = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0)
  return { x, y }
}

/**
 * Fit diagrams cleanly inside the reading column by default so the full
 * architecture is immediately visible without blind horizontal cropping.
 * Users can toggle `原大` inline or open the interactive pan/zoom lightbox.
 */
function applyInlineSvgSizing(block) {
  if (!block?.isConnected) return
  const stageEl = block.querySelector('.siling-mermaid-stage')
  const svg = stageEl?.querySelector('svg')
  const status = block.querySelector('.siling-mermaid-status')
  const fitBtn = block.querySelector('[data-mermaid-fit-toggle]')
  if (!stageEl || !svg) return

  const view = block.getAttribute('data-mermaid-view') || 'diagram'
  const state = block.getAttribute('data-mermaid-state')
  if (state !== 'ready' || view !== 'diagram' || stageEl.hidden) {
    if (fitBtn) fitBtn.hidden = true
    if (state === 'ready' && status) {
      status.textContent = ''
      status.hidden = true
    }
    return
  }

  const dims = parseSvgIntrinsicSize(svg)
  if (!dims) {
    svg.style.width = '100%'
    svg.style.maxWidth = '100%'
    svg.style.minWidth = '0'
    svg.style.height = 'auto'
    if (fitBtn) fitBtn.hidden = true
    if (status) {
      status.textContent = ''
      status.hidden = true
    }
    return
  }

  const naturalW = Math.round(dims.width)
  const naturalH = Math.round(dims.height)
  svg.dataset.naturalWidth = String(naturalW)
  svg.dataset.naturalHeight = String(naturalH)
  svg.removeAttribute('height')
  svg.style.display = 'block'
  svg.style.marginInline = 'auto'
  svg.style.height = 'auto'

  const pad = readInlinePadding(stageEl)
  const stageW = stageEl.clientWidth
  const availW = stageW > 0 ? Math.max(180, stageW - pad.x) : naturalW
  const maxInlineH =
    typeof window !== 'undefined' ? Math.max(260, Math.min(580, Math.round(window.innerHeight * 0.68))) : 560
  const fitScale = Math.min(1, availW / naturalW, maxInlineH / naturalH)
  const needsScale = fitScale < FIT_HINT_THRESHOLD
  const fitMode = block.getAttribute('data-mermaid-fit') === 'actual' ? 'actual' : 'fit'

  if (fitMode === 'actual' && needsScale) {
    svg.style.width = `${naturalW}px`
    svg.style.maxWidth = 'none'
    svg.style.minWidth = '0'
    stageEl.classList.remove('is-scaled-down')
    stageEl.classList.add('is-actual-scroll')
    stageEl.setAttribute('title', '双击放大查看')
  } else {
    if (fitMode === 'actual' && !needsScale) {
      block.setAttribute('data-mermaid-fit', 'fit')
    }
    const fittedW = Math.max(120, Math.round(naturalW * fitScale))
    svg.style.width = `${fittedW}px`
    svg.style.maxWidth = '100%'
    svg.style.minWidth = '0'
    stageEl.classList.toggle('is-scaled-down', needsScale)
    stageEl.classList.remove('is-actual-scroll')
    stageEl.setAttribute('title', needsScale ? '点击放大查看细节' : '双击放大查看')
  }

  block.setAttribute('data-mermaid-fit-scale', fitScale.toFixed(3))

  if (fitBtn) {
    fitBtn.hidden = !needsScale
    const showingActual = fitMode === 'actual' && needsScale
    fitBtn.textContent = showingActual ? '适应' : '原大'
    fitBtn.title = showingActual ? '缩放适应当前宽度' : '按 100% 原大尺寸滚动查看'
    fitBtn.setAttribute('aria-pressed', showingActual ? 'true' : 'false')
  }

  if (status) {
    if (needsScale) {
      status.textContent =
        fitMode === 'actual'
          ? '原大 · 可滑动 · 双击放大'
          : `已缩放 ${Math.round(fitScale * 100)}% · 点击放大`
      status.hidden = false
    } else {
      status.textContent = ''
      status.hidden = true
    }
  }
}

function decodeSource(block) {
  try {
    return decodeURIComponent(block?.getAttribute('data-mermaid-source') || '')
  } catch {
    return block?.querySelector('.siling-mermaid-source code')?.textContent || ''
  }
}

function summarizeError(err) {
  const raw = String(err?.message || err || '未知错误').replace(/\s+/g, ' ').trim()
  if (raw.length > 140) return `${raw.slice(0, 140)}…`
  return raw
}

function isChunkLoadError(err) {
  const msg = String(err?.message || '')
  return /按需模块|chunk/i.test(msg)
}

function setBlockView(block, mode) {
  const next = mode === 'source' ? 'source' : 'diagram'
  block.setAttribute('data-mermaid-view', next)
  const stage = block.querySelector('.siling-mermaid-stage')
  const sourcePre = block.querySelector('.siling-mermaid-source')
  const state = block.getAttribute('data-mermaid-state')
  const hasSvg = state === 'ready' && Boolean(stage?.querySelector('svg'))
  if (stage) stage.hidden = !(next === 'diagram' && hasSvg)
  if (sourcePre) sourcePre.hidden = !(next === 'source' || !hasSvg)
  for (const btn of block.querySelectorAll('[data-mermaid-mode]')) {
    const active = btn.getAttribute('data-mermaid-mode') === next
    btn.classList.toggle('is-active', active)
    btn.setAttribute('aria-pressed', active ? 'true' : 'false')
  }
  applyInlineSvgSizing(block)
}

function applyReadySvg(block, svgMarkup, cacheKey) {
  const stage = block.querySelector('.siling-mermaid-stage')
  const status = block.querySelector('.siling-mermaid-status')
  const errorBar = block.querySelector('.siling-mermaid-error')
  const expandBtn = block.querySelector('[data-mermaid-expand]')
  if (!stage) return

  stage.innerHTML = svgMarkup
  block.setAttribute('data-mermaid-state', 'ready')
  block.setAttribute('data-mermaid-render-key', cacheKey)
  if (status) {
    status.textContent = ''
    status.hidden = true
  }
  if (errorBar) errorBar.hidden = true
  if (expandBtn) expandBtn.disabled = false

  const currentView = block.getAttribute('data-mermaid-view') || 'diagram'
  setBlockView(block, currentView)
}

function applyErrorState(block, err, cacheKey) {
  const status = block.querySelector('.siling-mermaid-status')
  const errorBar = block.querySelector('.siling-mermaid-error')
  const errorText = block.querySelector('.siling-mermaid-error-text')
  const retryBtn = block.querySelector('[data-mermaid-retry]')
  const expandBtn = block.querySelector('[data-mermaid-expand]')
  const fitBtn = block.querySelector('[data-mermaid-fit-toggle]')
  const stage = block.querySelector('.siling-mermaid-stage')
  const sourcePre = block.querySelector('.siling-mermaid-source')

  block.setAttribute('data-mermaid-state', 'error')
  block.setAttribute('data-mermaid-render-key', cacheKey)
  if (status) {
    status.textContent = ''
    status.hidden = true
  }
  if (stage) {
    stage.hidden = true
    stage.innerHTML = ''
    stage.classList.remove('is-scaled-down', 'is-actual-scroll')
  }
  if (sourcePre) sourcePre.hidden = false
  if (expandBtn) expandBtn.disabled = true
  if (fitBtn) fitBtn.hidden = true
  if (errorText) {
    errorText.textContent = isChunkLoadError(err)
      ? `图表组件加载失败：${summarizeError(err)} · 已显示源码`
      : `图表语法或渲染失败：${summarizeError(err)} · 已显示源码`
  }
  if (retryBtn) {
    retryBtn.hidden = false
  }
  if (errorBar) errorBar.hidden = false
}

function copyTextWithFeedback(text, btn) {
  if (!btn || !navigator.clipboard?.writeText) return
  navigator.clipboard
    .writeText(text)
    .then(() => {
      if (!btn.isConnected) return
      const prev = btn.getAttribute('data-mermaid-label') || btn.textContent || '复制'
      btn.setAttribute('data-mermaid-label', prev)
      btn.textContent = '已复制'
      if (btn._silingCopyTimer) clearTimeout(btn._silingCopyTimer)
      btn._silingCopyTimer = setTimeout(() => {
        if (btn.isConnected) btn.textContent = prev
      }, 1400)
    })
    .catch(() => {})
}

function clampZoom(z) {
  return Math.max(LIGHTBOX_ZOOM_MIN, Math.min(LIGHTBOX_ZOOM_MAX, Math.round(z * 100) / 100))
}

function closeActiveLightbox() {
  if (!_activeLightbox) return
  const cleanup = _activeLightbox.cleanup
  _activeLightbox = null
  cleanup()
}

function openMermaidLightbox({ source, svgMarkup, triggerEl }) {
  if (typeof document === 'undefined' || !document.body) return
  closeActiveLightbox()

  const prevFocus = triggerEl || document.activeElement
  const prevBodyOverflow = document.body.style.overflow
  let scale = 1
  let naturalSize = null
  let isFitMode = true
  let alive = true
  let dragState = null
  let suppressBackdropClick = false

  const overlay = document.createElement('div')
  overlay.className = 'siling-mermaid-lightbox'
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')
  overlay.setAttribute('aria-label', 'Mermaid 图表预览')
  overlay.setAttribute('data-mermaid-lightbox', '')

  const bar = document.createElement('div')
  bar.className = 'siling-mermaid-lightbox-bar'
  bar.addEventListener('click', (e) => e.stopPropagation())

  const titleWrap = document.createElement('div')
  titleWrap.className = 'siling-mermaid-lightbox-title-wrap'

  const title = document.createElement('span')
  title.className = 'siling-mermaid-lightbox-title'
  title.textContent = 'Mermaid 图表'

  const hint = document.createElement('span')
  hint.className = 'siling-mermaid-lightbox-hint'
  hint.textContent = '拖拽平移 · 双击切换 100% · Ctrl/⌘ + 滚轮缩放'

  titleWrap.append(title, hint)

  const controls = document.createElement('div')
  controls.className = 'siling-mermaid-lightbox-controls'
  controls.setAttribute('role', 'group')
  controls.setAttribute('aria-label', '图表缩放控制')

  const makeBtn = (label, attrs = {}) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'siling-mermaid-lightbox-btn'
    b.textContent = label
    for (const [k, v] of Object.entries(attrs)) {
      b.setAttribute(k, v)
    }
    return b
  }

  const zoomOutBtn = makeBtn('−', { 'aria-label': '缩小', title: '缩小 (-)', 'data-mermaid-lb-zoom-out': '1' })
  const zoomValBtn = makeBtn('100%', {
    'aria-label': '还原为 100% 原始大小',
    title: '还原为 100% (0)',
    'data-mermaid-lb-reset': '1',
  })
  zoomValBtn.classList.add('is-val')
  const zoomInBtn = makeBtn('+', { 'aria-label': '放大', title: '放大 (+)', 'data-mermaid-lb-zoom-in': '1' })
  const fitBtn = makeBtn('适应', { 'aria-label': '适应窗口大小', title: '适应窗口', 'data-mermaid-lb-fit': '1' })
  const copyBtn = makeBtn('复制源码', { 'aria-label': '复制 Mermaid 源码', 'data-mermaid-lb-copy': '1' })
  const closeBtn = makeBtn('✕', { 'aria-label': '关闭图表预览', title: '关闭 (Esc)', 'data-mermaid-lb-close': '1' })
  closeBtn.classList.add('is-close')

  const sep = document.createElement('span')
  sep.className = 'siling-mermaid-lightbox-sep'
  sep.setAttribute('aria-hidden', 'true')

  controls.append(zoomOutBtn, zoomValBtn, zoomInBtn, fitBtn, sep, copyBtn, closeBtn)
  bar.append(titleWrap, controls)

  const stage = document.createElement('div')
  stage.className = 'siling-mermaid-lightbox-stage'

  const inner = document.createElement('div')
  inner.className = 'siling-mermaid-lightbox-canvas'
  stage.appendChild(inner)

  overlay.append(bar, stage)
  document.body.appendChild(overlay)
  document.body.style.overflow = 'hidden'

  const syncZoomUi = () => {
    const svg = inner.querySelector('svg')
    if (svg && naturalSize) {
      svg.style.display = 'block'
      svg.style.marginInline = 'auto'
      svg.style.width = `${Math.round(naturalSize.width * scale)}px`
      svg.style.maxWidth = 'none'
      svg.style.minWidth = '0'
      svg.style.height = 'auto'
    }
    zoomValBtn.textContent = `${Math.round(scale * 100)}%`
    zoomOutBtn.disabled = scale <= LIGHTBOX_ZOOM_MIN
    zoomInBtn.disabled = scale >= LIGHTBOX_ZOOM_MAX
    fitBtn.classList.toggle('is-active', isFitMode)
    overlay.setAttribute('data-mermaid-lb-scale', String(scale))
  }

  const computeFitScale = () => {
    if (!naturalSize) return 1
    const availW = Math.max(240, stage.clientWidth - 64)
    const availH = Math.max(200, stage.clientHeight - 56)
    return clampZoom(Math.min(availW / naturalSize.width, availH / naturalSize.height, 1))
  }

  const mountSvg = (markup, { autoFit = false } = {}) => {
    inner.innerHTML = namespaceSvgIds(markup, 'lb')
    const svg = inner.querySelector('svg')
    if (svg) {
      naturalSize = parseSvgIntrinsicSize(svg)
      svg.removeAttribute('height')
      if (autoFit && naturalSize) {
        scale = computeFitScale()
        isFitMode = true
      }
    }
    syncZoomUi()
  }

  mountSvg(svgMarkup, { autoFit: true })

  const zoomTo = (nextScale, anchorClientX, anchorClientY) => {
    const prevScale = scale
    const clamped = clampZoom(nextScale)
    if (clamped === prevScale) return
    isFitMode = false
    const stageRect = stage.getBoundingClientRect()
    const anchorX = anchorClientX != null ? anchorClientX - stageRect.left : stage.clientWidth / 2
    const anchorY = anchorClientY != null ? anchorClientY - stageRect.top : stage.clientHeight / 2
    const ratio = clamped / prevScale
    const nextScrollLeft = (stage.scrollLeft + anchorX) * ratio - anchorX
    const nextScrollTop = (stage.scrollTop + anchorY) * ratio - anchorY
    scale = clamped
    syncZoomUi()
    stage.scrollLeft = Math.max(0, nextScrollLeft)
    stage.scrollTop = Math.max(0, nextScrollTop)
  }

  const zoomBy = (delta) => zoomTo(scale + delta)

  const resetZoom = () => {
    isFitMode = false
    scale = 1
    syncZoomUi()
  }

  const fitZoom = () => {
    scale = computeFitScale()
    isFitMode = true
    syncZoomUi()
    stage.scrollLeft = 0
    stage.scrollTop = 0
  }

  zoomOutBtn.addEventListener('click', () => zoomBy(-LIGHTBOX_ZOOM_STEP))
  zoomInBtn.addEventListener('click', () => zoomBy(LIGHTBOX_ZOOM_STEP))
  zoomValBtn.addEventListener('click', resetZoom)
  fitBtn.addEventListener('click', fitZoom)
  copyBtn.addEventListener('click', () => copyTextWithFeedback(source, copyBtn))
  closeBtn.addEventListener('click', closeActiveLightbox)
  overlay.addEventListener('click', (e) => {
    if (suppressBackdropClick) {
      suppressBackdropClick = false
      return
    }
    if (e.target === overlay || e.target === stage) closeActiveLightbox()
  })

  const onPointerDown = (e) => {
    if (e.button !== 0 || e.target?.closest?.('button')) return
    dragState = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startLeft: stage.scrollLeft,
      startTop: stage.scrollTop,
      moved: false,
    }
    stage.setPointerCapture?.(e.pointerId)
    stage.classList.add('is-panning')
  }

  const onPointerMove = (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return
    const dx = e.clientX - dragState.startX
    const dy = e.clientY - dragState.startY
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) dragState.moved = true
    stage.scrollLeft = dragState.startLeft - dx
    stage.scrollTop = dragState.startTop - dy
  }

  const endDrag = (e) => {
    if (!dragState || (e.pointerId != null && e.pointerId !== dragState.pointerId)) return
    if (dragState.moved) suppressBackdropClick = true
    stage.releasePointerCapture?.(dragState.pointerId)
    stage.classList.remove('is-panning')
    dragState = null
  }

  const onStageDblClick = (e) => {
    if (e.target?.closest?.('button')) return
    if (isFitMode && naturalSize && computeFitScale() < 0.99) {
      zoomTo(1, e.clientX, e.clientY)
    } else {
      fitZoom()
    }
  }

  const onKeyDown = (e) => {
    if (isImeComposingEvent(e)) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeActiveLightbox()
      return
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return
    if (e.key === '+' || e.key === '=') {
      e.preventDefault()
      zoomBy(LIGHTBOX_ZOOM_STEP)
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault()
      zoomBy(-LIGHTBOX_ZOOM_STEP)
    } else if (e.key === '0') {
      e.preventDefault()
      resetZoom()
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      stage.scrollLeft -= LIGHTBOX_PAN_KEY_STEP
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      stage.scrollLeft += LIGHTBOX_PAN_KEY_STEP
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      stage.scrollTop -= LIGHTBOX_PAN_KEY_STEP
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      stage.scrollTop += LIGHTBOX_PAN_KEY_STEP
    }
  }

  const onWheel = (e) => {
    if (!e.ctrlKey && !e.metaKey) return
    e.preventDefault()
    const step = e.deltaY < 0 ? 0.2 : -0.2
    zoomTo(scale + step, e.clientX, e.clientY)
  }

  let resizeObs = null
  if (typeof ResizeObserver !== 'undefined') {
    resizeObs = new ResizeObserver(() => {
      if (!alive || !isFitMode) return
      const next = computeFitScale()
      if (Math.abs(next - scale) > 0.01) {
        scale = next
        syncZoomUi()
      }
    })
    resizeObs.observe(stage)
  }

  const offTheme = subscribeTheme(async (theme) => {
    if (!alive) return
    const cacheKey = `${theme.key}:${source}`
    const hit = getCachedSvg(cacheKey)
    if (hit) {
      mountSvg(hit)
      return
    }
    try {
      const mod = await loadLazyChunk('mermaid')
      if (!alive || typeof mod?.renderMermaidSvg !== 'function') return
      const res = await mod.renderMermaidSvg({
        code: source,
        id: 'siling-mmd-lb',
        isDark: theme.isDark,
        accent: theme.accent,
      })
      if (!alive) return
      setCachedSvg(cacheKey, res.svg)
      mountSvg(res.svg)
    } catch {}
  })

  stage.addEventListener('pointerdown', onPointerDown)
  stage.addEventListener('pointermove', onPointerMove)
  stage.addEventListener('pointerup', endDrag)
  stage.addEventListener('pointercancel', endDrag)
  stage.addEventListener('dblclick', onStageDblClick)
  stage.addEventListener('wheel', onWheel, { passive: false })
  window.addEventListener('keydown', onKeyDown, true)

  const rafId = requestAnimationFrame(() => {
    closeBtn.focus?.()
  })

  _activeLightbox = {
    cleanup() {
      alive = false
      cancelAnimationFrame(rafId)
      resizeObs?.disconnect()
      offTheme()
      stage.removeEventListener('pointerdown', onPointerDown)
      stage.removeEventListener('pointermove', onPointerMove)
      stage.removeEventListener('pointerup', endDrag)
      stage.removeEventListener('pointercancel', endDrag)
      stage.removeEventListener('dblclick', onStageDblClick)
      stage.removeEventListener('wheel', onWheel)
      window.removeEventListener('keydown', onKeyDown, true)
      document.body.style.overflow = prevBodyOverflow
      overlay.remove()
      if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected !== false) {
        try {
          prevFocus.focus()
        } catch {}
      }
    },
  }
}

/**
 * Hydrate all `.siling-mermaid-block` elements inside `hostRef.current`.
 * Performs zero work and never loads `chunk-mermaid` when no diagram is present.
 */
export function useMermaidDiagrams(hostRef, htmlKey, { streaming = false } = {}) {
  useEffect(() => {
    const root = hostRef?.current
    if (!root || typeof document === 'undefined') return undefined

    let alive = true
    let hasBlocks = false
    let offTheme = () => {}
    let resizeObs = null
    let resizeRaf = 0

    const renderBlock = async (block, theme, { force = false } = {}) => {
      if (!block?.isConnected) return
      if (block.getAttribute('data-mermaid-state') === 'streaming') return
      const source = decodeSource(block)
      if (!source.trim()) return

      const cacheKey = `${theme.key}:${source}`
      if (!force && block.getAttribute('data-mermaid-render-key') === cacheKey) {
        const state = block.getAttribute('data-mermaid-state')
        if (state === 'ready') {
          applyInlineSvgSizing(block)
          return
        }
        if (state === 'error') return
      }

      const cached = !force ? getCachedSvg(cacheKey) : undefined
      if (cached) {
        applyReadySvg(block, cached, cacheKey)
        return
      }

      const status = block.querySelector('.siling-mermaid-status')
      const errorBar = block.querySelector('.siling-mermaid-error')
      block.setAttribute('data-mermaid-state', 'loading')
      if (status) {
        status.textContent = '正在渲染图表…'
        status.hidden = false
      }
      if (errorBar) errorBar.hidden = true

      try {
        const mod = await loadLazyChunk('mermaid')
        if (!alive || !block.isConnected) return
        if (typeof mod?.renderMermaidSvg !== 'function') {
          throw new Error('按需模块 mermaid 缺少导出 renderMermaidSvg')
        }
        const res = await mod.renderMermaidSvg({
          code: source,
          id: 'siling-mmd',
          isDark: theme.isDark,
          accent: theme.accent,
        })
        if (!alive || !block.isConnected) return
        setCachedSvg(cacheKey, res.svg)
        applyReadySvg(block, res.svg, cacheKey)
      } catch (err) {
        if (!alive || !block.isConnected) return
        applyErrorState(block, err, cacheKey)
      }
    }

    const refitAllBlocks = () => {
      if (!alive || !root.isConnected) return
      for (const block of root.querySelectorAll('.siling-mermaid-block')) {
        applyInlineSvgSizing(block)
      }
    }

    const scanAndRender = (theme = readThemeState(), opts = {}) => {
      if (!alive || !root.isConnected) return
      const blocks = root.querySelectorAll('.siling-mermaid-block')
      if (!blocks.length) return
      hasBlocks = true
      for (const block of blocks) {
        void renderBlock(block, theme, opts)
      }
    }

    const openFromBlock = (block, triggerEl) => {
      const stage = block?.querySelector('.siling-mermaid-stage')
      if (!block || !stage || stage.hidden || !stage.innerHTML) return
      const expandBtn = block.querySelector('[data-mermaid-expand]')
      openMermaidLightbox({
        source: decodeSource(block),
        svgMarkup: stage.innerHTML,
        triggerEl: triggerEl || expandBtn || stage,
      })
    }

    const handleClick = (e) => {
      const block = e.target?.closest?.('.siling-mermaid-block')
      if (!block || !root.contains(block)) return

      const modeBtn = e.target.closest?.('[data-mermaid-mode]')
      if (modeBtn) {
        e.preventDefault()
        e.stopPropagation()
        setBlockView(block, modeBtn.getAttribute('data-mermaid-mode'))
        return
      }

      const fitToggleBtn = e.target.closest?.('[data-mermaid-fit-toggle]')
      if (fitToggleBtn) {
        e.preventDefault()
        e.stopPropagation()
        const nextFit = block.getAttribute('data-mermaid-fit') === 'actual' ? 'fit' : 'actual'
        block.setAttribute('data-mermaid-fit', nextFit)
        applyInlineSvgSizing(block)
        return
      }

      const copyBtn = e.target.closest?.('[data-mermaid-copy]')
      if (copyBtn) {
        e.preventDefault()
        e.stopPropagation()
        copyTextWithFeedback(decodeSource(block), copyBtn)
        return
      }

      const expandBtn = e.target.closest?.('[data-mermaid-expand]')
      if (expandBtn && !expandBtn.disabled) {
        e.preventDefault()
        e.stopPropagation()
        openFromBlock(block, expandBtn)
        return
      }

      const retryBtn = e.target.closest?.('[data-mermaid-retry]')
      if (retryBtn) {
        e.preventDefault()
        e.stopPropagation()
        void renderBlock(block, readThemeState(), { force: true })
        return
      }

      const stage = e.target.closest?.('.siling-mermaid-stage')
      if (stage && stage.classList.contains('is-scaled-down') && !stage.hidden) {
        const sel = window.getSelection?.()?.toString?.() || ''
        if (sel.trim()) return
        openFromBlock(block, expandBtn || stage)
      }
    }

    const handleDblClick = (e) => {
      const stage = e.target?.closest?.('.siling-mermaid-stage')
      if (!stage || !root.contains(stage)) return
      const block = stage.closest('.siling-mermaid-block')
      if (!block || stage.hidden || !stage.innerHTML) return
      const sel = window.getSelection?.()?.toString?.() || ''
      if (sel.trim()) return
      openFromBlock(block, block.querySelector('[data-mermaid-expand]') || stage)
    }

    scanAndRender()
    if (hasBlocks) {
      offTheme = subscribeTheme((theme) => {
        scanAndRender(theme)
      })
      if (typeof ResizeObserver !== 'undefined') {
        resizeObs = new ResizeObserver(() => {
          if (resizeRaf) cancelAnimationFrame(resizeRaf)
          resizeRaf = requestAnimationFrame(refitAllBlocks)
        })
        resizeObs.observe(root)
      }
    }

    root.addEventListener('click', handleClick)
    root.addEventListener('dblclick', handleDblClick)
    return () => {
      alive = false
      if (resizeRaf) cancelAnimationFrame(resizeRaf)
      resizeObs?.disconnect()
      offTheme()
      root.removeEventListener('click', handleClick)
      root.removeEventListener('dblclick', handleDblClick)
    }
  }, [hostRef, htmlKey, streaming])
}
