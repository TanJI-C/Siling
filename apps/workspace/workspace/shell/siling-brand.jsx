import React from 'react'

export const SILING_ACCENT_STORAGE_KEY = 'siling.theme.accent'
export const SILING_ACCENT_EVENT = 'siling:accent-changed'

const VALID_ACCENTS = new Set(['crimson', 'blue'])

export function normalizeSilingAccent(value) {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return VALID_ACCENTS.has(clean) ? clean : 'crimson'
}

export function readSilingAccent() {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(SILING_ACCENT_STORAGE_KEY)
      if (saved) return normalizeSilingAccent(saved)
    }
  } catch {
    // ignore storage access issues
  }
  return 'crimson'
}

export function applySilingAccent(nextAccent = readSilingAccent()) {
  const clean = normalizeSilingAccent(nextAccent)
  try {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.dataset.silingAccent = clean
    }
  } catch {
    // ignore DOM errors in headless tests
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SILING_ACCENT_STORAGE_KEY, clean)
    }
  } catch {
    // ignore storage errors
  }
  try {
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(SILING_ACCENT_EVENT, { detail: { accent: clean } }))
    }
  } catch {
    // ignore
  }
  return clean
}

const SILING_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><rect width="1024" height="1024" rx="224" fill="#141417"/><path d="M 384 472 L 582 274 Q 610 246 638 274 L 848 484 Q 876 512 848 540 L 638 750 Q 610 778 582 750 L 548 716" fill="none" stroke="#E02424" stroke-width="58" stroke-linecap="butt" stroke-linejoin="round"/><path d="M 522 342 L 442 262 Q 414 234 386 262 L 268 380 Q 240 408 268 436 L 492 660 Q 520 688 492 716 L 442 766 Q 414 794 386 766 L 206 586" fill="none" stroke="#141417" stroke-width="98" stroke-linecap="round" stroke-linejoin="round"/><path d="M 522 342 L 442 262 Q 414 234 386 262 L 268 380 Q 240 408 268 436 L 492 660 Q 520 688 492 716 L 442 766 Q 414 794 386 766 L 206 586" fill="none" stroke="#F8F7F4" stroke-width="58" stroke-linecap="round" stroke-linejoin="round"/><rect x="536" y="510" width="46" height="106" rx="23" fill="#F8F7F4"/><polygon points="559,398 609,448 559,498 509,448" fill="#F8F7F4"/><polygon points="559,414 593,448 559,482 525,448" fill="#E02424"/><polygon points="559,423 559,448 534,448" fill="#F8F7F4"/></svg>`

export function installSilingFavicon() {
  if (typeof document === 'undefined' || !document.head) return
  try {
    const href = 'data:image/svg+xml,' + encodeURIComponent(SILING_FAVICON_SVG)
    let link = document.head.querySelector('link[data-siling-favicon]')
    if (!link) {
      for (const existing of document.head.querySelectorAll('link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]')) {
        existing.remove()
      }
      link = document.createElement('link')
      link.rel = 'icon'
      link.type = 'image/svg+xml'
      link.setAttribute('data-siling-favicon', '1')
      document.head.appendChild(link)
    }
    if (link.href !== href) link.href = href
  } catch {
    // ignore in non-browser contexts
  }
}

let silingMarkUid = 0

/**
 * Siling (硅绫 / 司灵) canonical 45° Gestalt Shared-Spine vector mark.
 * Uses `currentColor` for the porcelain/ink S + i strokes and `#E02424` for the Ling crimson diamond.
 */
export function SilingMark({ size = 18, className = '', title = '' }) {
  const maskIdRef = React.useRef(null)
  if (!maskIdRef.current) {
    silingMarkUid += 1
    maskIdRef.current = `siling-mark-mask-${silingMarkUid}`
  }
  const maskId = maskIdRef.current
  return (
    <svg
      aria-hidden={title ? undefined : 'true'}
      role={title ? 'img' : undefined}
      aria-label={title || undefined}
      viewBox="150 184 780 656"
      width={size}
      height={size}
      className={className}
      fill="none"
    >
      <defs>
        <mask id={maskId}>
          <rect x="0" y="0" width="1024" height="1024" fill="#FFFFFF" />
          <path
            d="M 522 342 L 442 262 Q 414 234 386 262 L 268 380 Q 240 408 268 436 L 492 660 Q 520 688 492 716 L 442 766 Q 414 794 386 766 L 206 586"
            fill="none"
            stroke="#000000"
            strokeWidth="96"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </mask>
      </defs>
      <path
        d="M 384 472 L 582 274 Q 610 246 638 274 L 848 484 Q 876 512 848 540 L 638 750 Q 610 778 582 750 L 548 716"
        stroke="var(--siling-mark-red, #E02424)"
        strokeWidth="56"
        strokeLinecap="butt"
        strokeLinejoin="round"
        mask={`url(#${maskId})`}
      />
      <path
        d="M 522 342 L 442 262 Q 414 234 386 262 L 268 380 Q 240 408 268 436 L 492 660 Q 520 688 492 716 L 442 766 Q 414 794 386 766 L 206 586"
        stroke="currentColor"
        strokeWidth="56"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="536" y="510" width="46" height="106" rx="23" fill="currentColor" />
      <polygon points="559,398 609,448 559,498 509,448" fill="currentColor" />
      <polygon points="559,414 593,448 559,482 525,448" fill="var(--siling-mark-red, #E02424)" />
      <polygon points="559,423 559,448 534,448" fill="#F8F7F4" />
    </svg>
  )
}
