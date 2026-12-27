/**
 * Pure image attachment URL validation & lightbox zoom math helpers.
 *
 * Shared across `UawComposer`, `UawTimeline`, `QuickChatView`, and unit tests
 * with zero React/DOM dependencies.
 */

export const SAFE_IMAGE_SRC_RE =
  /^(?:\/?api\/uaw\.asset\?|data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif);base64,|https?:\/\/)/i

export const PREVIEW_ZOOM_MIN = 0.5
export const PREVIEW_ZOOM_MAX = 4
export const PREVIEW_ZOOM_STEP = 0.25
export const PREVIEW_ZOOM_TOGGLE = 2

export function isSafePreviewImageSrc(rawSrc) {
  const src = typeof rawSrc === 'string' ? rawSrc.trim() : ''
  return Boolean(src && SAFE_IMAGE_SRC_RE.test(src))
}

export function resolveRenderableImageSrc(att) {
  if (!att || typeof att !== 'object') return ''
  const isImage = Boolean(
    att.isImage ||
      att.kind === 'image' ||
      /^image\//i.test(String(att.mimeType || '')) ||
      /^data:image\//i.test(String(att.dataUrl || att.url || '')),
  )
  if (!isImage) return ''
  for (const candidate of [att.assetUrl, att.dataUrl, att.url]) {
    if (isSafePreviewImageSrc(candidate)) return candidate.trim()
  }
  return ''
}

export function clampPreviewZoom(scale) {
  const n = Number(scale)
  if (!Number.isFinite(n)) return 1
  const clamped = Math.min(PREVIEW_ZOOM_MAX, Math.max(PREVIEW_ZOOM_MIN, n))
  return Math.round(clamped * 100) / 100
}

export function stepPreviewZoom(currentScale, direction = 1, step = PREVIEW_ZOOM_STEP) {
  const base = Number.isFinite(Number(currentScale)) ? Number(currentScale) : 1
  const delta = direction < 0 ? -Math.abs(step) : Math.abs(step)
  return clampPreviewZoom(base + delta)
}

export function formatZoomPercent(scale) {
  return `${Math.round(clampPreviewZoom(scale) * 100)}%`
}
