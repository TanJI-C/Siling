// Pure zoom-scale math and viewport scroll-anchor helpers for PdfReader.
// Keeps the user's current reading position (page + normalized coordinates) stationary
// across toolbar zoom, Ctrl/Cmd+Wheel zoom, fit-width toggles, and fit-width resizes
// in both Chromium and WebKit/WKWebView (without relying on CSS overflow-anchor).

export const BASE_PDF_SCALE = 96 / 72
export const ZOOM_MIN = 0.5
export const ZOOM_MAX = 3
export const ZOOM_STEPS = [0.5, 0.6, 0.75, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2, 2.5, 3]

export function computeEffectiveZoomScale({
  zoomMode,
  zoomScale,
  containerWidth,
  baseWidth,
}) {
  if (zoomMode !== 'fit-width') {
    return Number.isFinite(zoomScale) && zoomScale > 0 ? zoomScale : 1
  }
  const avail = Math.max(260, (containerWidth || 680) - 32)
  const denom = Math.max(1, baseWidth || 612 * BASE_PDF_SCALE)
  return avail / denom
}

export function computeSteppedZoomScale(currentScale, dir) {
  const safe = Number.isFinite(currentScale) && currentScale > 0 ? currentScale : 1
  if (dir > 0) {
    return ZOOM_STEPS.find((z) => z > safe + 0.02) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (ZOOM_STEPS[i] < safe - 0.02) return ZOOM_STEPS[i]
  }
  return ZOOM_STEPS[0]
}

export function computeWheelZoomScale(currentScale, deltaY) {
  const safe = Number.isFinite(currentScale) && currentScale > 0 ? currentScale : 1
  if (!deltaY) return safe
  const factor = deltaY < 0 ? 1.1 : 0.9
  return Math.round(Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, safe * factor)) * 100) / 100
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value))
}

function findClosestPage(pageNodes, numPages, targetClientY) {
  let lo = 1
  let hi = numPages
  let bestPage = 0
  let bestRect = null
  let bestDist = Infinity

  const consider = (pageNum) => {
    const node = pageNodes.get(pageNum)
    if (!node) return null
    const rect = node.getBoundingClientRect()
    if (!(rect.width > 0 && rect.height > 0)) return null
    const dist =
      targetClientY < rect.top
        ? rect.top - targetClientY
        : targetClientY > rect.bottom
          ? targetClientY - rect.bottom
          : 0
    if (dist < bestDist) {
      bestDist = dist
      bestPage = pageNum
      bestRect = rect
    }
    return rect
  }

  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const rect = consider(mid)
    if (!rect) {
      for (let p = 1; p <= numPages; p += 1) consider(p)
      break
    }
    if (targetClientY < rect.top) {
      hi = mid - 1
    } else if (targetClientY > rect.bottom) {
      lo = mid + 1
    } else {
      return { pageNumber: mid, rect }
    }
  }
  return bestPage ? { pageNumber: bestPage, rect: bestRect } : null
}

export function captureScrollAnchor({
  scrollEl,
  pageNodes,
  numPages,
  pointerClientX,
  pointerClientY,
  sampleOriginY,
}) {
  if (!scrollEl || !pageNodes || !pageNodes.size || !(numPages > 0)) return null
  const scrollRect = scrollEl.getBoundingClientRect()
  if (!(scrollRect.width > 0 && scrollRect.height > 0)) return null

  const clientLeft = scrollEl.clientLeft || 0
  const clientTop = scrollEl.clientTop || 0
  const clientWidth = scrollEl.clientWidth || scrollRect.width
  const clientHeight = scrollEl.clientHeight || scrollRect.height
  const hasPointer = Number.isFinite(pointerClientX) && Number.isFinite(pointerClientY)

  // At the very top of the document, keep page 1 top pinned instead of pushing it upward on zoom-in.
  if (!hasPointer && scrollEl.scrollTop <= 2) {
    const firstNode = pageNodes.get(1)
    if (firstNode) {
      const rect = firstNode.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        const pageLeft = rect.left - scrollRect.left - clientLeft
        const pageTop = rect.top - scrollRect.top - clientTop
        const xFrac = clamp01((clientWidth / 2 - pageLeft) / rect.width)
        return {
          pageNumber: 1,
          xFrac,
          yFrac: 0,
          originX: pageLeft + xFrac * rect.width,
          originY: pageTop,
        }
      }
    }
  }

  const originX = hasPointer ? pointerClientX - scrollRect.left - clientLeft : clientWidth / 2
  const sampleY = hasPointer
    ? pointerClientY - scrollRect.top - clientTop
    : Number.isFinite(sampleOriginY)
      ? sampleOriginY
      : clientHeight / 2
  const targetClientY = scrollRect.top + clientTop + sampleY
  const match = findClosestPage(pageNodes, numPages, targetClientY)
  if (!match) return null

  const { pageNumber, rect } = match
  const pageLeft = rect.left - scrollRect.left - clientLeft
  const pageTop = rect.top - scrollRect.top - clientTop
  const xFrac = clamp01((originX - pageLeft) / rect.width)
  const yFrac = clamp01((sampleY - pageTop) / rect.height)
  const clampedDeltaY = pageTop + yFrac * rect.height - sampleY
  const targetOriginY = hasPointer ? sampleY : clientHeight / 2
  return {
    pageNumber,
    xFrac,
    yFrac,
    // Store the clamped point's viewport offset so gaps/margins don't distort during scaling.
    originX: pageLeft + xFrac * rect.width,
    originY: targetOriginY + clampedDeltaY,
  }
}

export function computeRestoredScrollPosition({
  anchor,
  scrollRect,
  clientLeft = 0,
  clientTop = 0,
  clientWidth = 0,
  clientHeight = 0,
  scrollWidth = 0,
  scrollHeight = 0,
  scrollLeft = 0,
  scrollTop = 0,
  pageRect,
}) {
  if (!anchor || !scrollRect || !pageRect) return null
  const anchorXInViewport = pageRect.left - scrollRect.left - clientLeft + anchor.xFrac * pageRect.width
  const anchorYInViewport = pageRect.top - scrollRect.top - clientTop + anchor.yFrac * pageRect.height
  const rawLeft = scrollLeft + (anchorXInViewport - anchor.originX)
  const rawTop = scrollTop + (anchorYInViewport - anchor.originY)
  const maxLeft = Math.max(0, scrollWidth - clientWidth)
  const maxTop = Math.max(0, scrollHeight - clientHeight)
  return {
    scrollLeft: Math.max(0, Math.min(maxLeft, rawLeft)),
    scrollTop: Math.max(0, Math.min(maxTop, rawTop)),
  }
}
