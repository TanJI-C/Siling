/**
 * Siling PWA Manifest, App Icon, and Minimal Pass-Through Service Worker Host.
 *
 * Registered via `ctx.connection.fetch.register` so phone browsers (iOS Safari
 * "Add to Home Screen" & Android Chrome "Install App") get a standalone full-screen
 * Siling experience with zero sensitive API response caching.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveCodeRoot } from '../../siling-paths.mjs'

const FALLBACK_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><rect width="1024" height="1024" rx="224" fill="#141417"/><path d="M 384 472 L 582 274 Q 610 246 638 274 L 848 484 Q 876 512 848 540 L 638 750 Q 610 778 582 750 L 548 716" fill="none" stroke="#E02424" stroke-width="58" stroke-linecap="butt" stroke-linejoin="round"/><path d="M 522 342 L 442 262 Q 414 234 386 262 L 268 380 Q 240 408 268 436 L 492 660 Q 520 688 492 716 L 442 766 Q 414 794 386 766 L 206 586" fill="none" stroke="#141417" stroke-width="98" stroke-linecap="round" stroke-linejoin="round"/><path d="M 522 342 L 442 262 Q 414 234 386 262 L 268 380 Q 240 408 268 436 L 492 660 Q 520 688 492 716 L 442 766 Q 414 794 386 766 L 206 586" fill="none" stroke="#F8F7F4" stroke-width="58" stroke-linecap="round" stroke-linejoin="round"/><rect x="536" y="510" width="46" height="106" rx="23" fill="#F8F7F4"/><polygon points="559,398 609,448 559,498 509,448" fill="#F8F7F4"/><polygon points="559,414 593,448 559,482 525,448" fill="#E02424"/><polygon points="559,423 559,448 534,448" fill="#F8F7F4"/></svg>`

const MANIFEST = Object.freeze({
  id: '/?workspace=agents',
  name: 'Siling · 多 Agent 工作台',
  short_name: 'Siling',
  description: 'Siling 本地优先多 Agent 工作台、Library、个人管家与邮件移动入口',
  start_url: '/?workspace=agents',
  scope: '/',
  display: 'standalone',
  orientation: 'portrait-primary',
  background_color: '#141417',
  theme_color: '#141417',
  icons: [
    {
      src: '/api/siling.pwa/icon.png',
      sizes: '1024x1024',
      type: 'image/png',
      purpose: 'any maskable',
    },
    {
      src: '/api/siling.pwa/icon.svg',
      sizes: 'any',
      type: 'image/svg+xml',
      purpose: 'any',
    },
  ],
})

const SERVICE_WORKER_JS = `self.addEventListener('install', () => {
  self.skipWaiting()
})
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})
`

export function registerPwaAssets(ctx) {
  let cachedPng = null
  const loadPngIcon = async () => {
    if (cachedPng !== null) return cachedPng
    const codeRoot = resolveCodeRoot(import.meta.url)
    for (const rel of ['assets/brand/siling-macos-icon-1024.png', 'assets/brand/siling-logo-1024-dark.png']) {
      try {
        cachedPng = await readFile(join(codeRoot, rel))
        return cachedPng
      } catch {}
    }
    cachedPng = Buffer.alloc(0)
    return cachedPng
  }

  ctx.connection.fetch.register({
    path: '/api/siling.pwa/manifest.webmanifest',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch() {
      return new Response(JSON.stringify(MANIFEST, null, 2), {
        status: 200,
        headers: {
          'Content-Type': 'application/manifest+json; charset=utf-8',
          'Cache-Control': 'private, max-age=3600',
        },
      })
    },
  })

  ctx.connection.fetch.register({
    path: '/api/siling.pwa/icon.png',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch() {
      const png = await loadPngIcon()
      if (png && png.byteLength > 0) {
        return new Response(png, {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            'Cache-Control': 'private, max-age=86400',
          },
        })
      }
      return new Response(FALLBACK_ICON_SVG, {
        status: 200,
        headers: {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'private, max-age=86400',
        },
      })
    },
  })

  ctx.connection.fetch.register({
    path: '/api/siling.pwa/icon.svg',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch() {
      return new Response(FALLBACK_ICON_SVG, {
        status: 200,
        headers: {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'private, max-age=86400',
        },
      })
    },
  })

  ctx.connection.fetch.register({
    path: '/api/siling.pwa/sw.js',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch() {
      return new Response(SERVICE_WORKER_JS, {
        status: 200,
        headers: {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Service-Worker-Allowed': '/',
          'Cache-Control': 'no-cache',
        },
      })
    },
  })
}
