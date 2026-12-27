import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clampPreviewZoom,
  formatZoomPercent,
  isSafePreviewImageSrc,
  PREVIEW_ZOOM_MAX,
  PREVIEW_ZOOM_MIN,
  resolveRenderableImageSrc,
  stepPreviewZoom,
} from '../workspace/agents/uaw-image-preview.mjs'

test('isSafePreviewImageSrc accepts local assets, safe data images, and http(s) URLs only', () => {
  assert.equal(isSafePreviewImageSrc('api/uaw.asset?id=123&name=shot.png'), true)
  assert.equal(isSafePreviewImageSrc('/api/uaw.asset?inline=abc.webp'), true)
  assert.equal(isSafePreviewImageSrc('data:image/png;base64,iVBORw0KGgo='), true)
  assert.equal(isSafePreviewImageSrc('data:image/jpeg;base64,/9j/4AAQ='), true)
  assert.equal(isSafePreviewImageSrc('https://example.com/plot.png'), true)
  assert.equal(isSafePreviewImageSrc('http://127.0.0.1:8787/fig.webp'), true)

  assert.equal(isSafePreviewImageSrc(''), false)
  assert.equal(isSafePreviewImageSrc('javascript:alert(1)'), false)
  assert.equal(isSafePreviewImageSrc('data:image/svg+xml;base64,PHN2Zz4='), false)
  assert.equal(isSafePreviewImageSrc('data:text/html;base64,PHNjcmlwdD4='), false)
  assert.equal(isSafePreviewImageSrc('file:///tmp/secret.png'), false)
})

test('resolveRenderableImageSrc handles pasted, uploaded, inline, and non-image attachments', () => {
  assert.equal(
    resolveRenderableImageSrc({
      id: 'u1',
      name: 'paste.png',
      mimeType: 'image/png',
      isImage: true,
      assetUrl: 'api/uaw.asset?id=u1&name=paste.png',
    }),
    'api/uaw.asset?id=u1&name=paste.png',
  )
  assert.equal(
    resolveRenderableImageSrc({
      name: 'shot.png',
      dataUrl: 'data:image/png;base64,AAAA',
    }),
    'data:image/png;base64,AAAA',
  )
  assert.equal(
    resolveRenderableImageSrc({
      kind: 'image',
      url: 'https://example.com/a.jpg',
    }),
    'https://example.com/a.jpg',
  )
  assert.equal(
    resolveRenderableImageSrc({
      name: 'notes.py',
      mimeType: 'text/x-python',
      isImage: false,
      assetUrl: 'api/uaw.asset?id=u2&name=notes.py',
    }),
    '',
  )
  assert.equal(
    resolveRenderableImageSrc({
      isImage: true,
      assetUrl: 'javascript:alert(1)',
    }),
    '',
  )
  assert.equal(resolveRenderableImageSrc(null), '')
})

test('zoom helpers clamp, step, and format percentages predictably', () => {
  assert.equal(clampPreviewZoom(0.1), PREVIEW_ZOOM_MIN)
  assert.equal(clampPreviewZoom(99), PREVIEW_ZOOM_MAX)
  assert.equal(clampPreviewZoom(Number.NaN), 1)
  assert.equal(stepPreviewZoom(1, 1), 1.25)
  assert.equal(stepPreviewZoom(1, -1), 0.75)
  assert.equal(stepPreviewZoom(PREVIEW_ZOOM_MAX, 1), PREVIEW_ZOOM_MAX)
  assert.equal(stepPreviewZoom(PREVIEW_ZOOM_MIN, -1), PREVIEW_ZOOM_MIN)
  assert.equal(formatZoomPercent(1), '100%')
  assert.equal(formatZoomPercent(2), '200%')
  assert.equal(formatZoomPercent(0.75), '75%')
})
