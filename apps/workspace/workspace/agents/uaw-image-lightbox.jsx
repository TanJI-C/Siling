/**
 * Shared Portaled Image Lightbox (`UawImageLightbox`).
 *
 * Rendered into `document.body` so pasted/attached/sent/screenshot images zoom cleanly
 * above every chat surface (`Hero`, `UnifiedAgentWorkspace`, floating `AgentChatWindow`,
 * and standalone `QuickChatView`) without getting clipped by `overflow: hidden` or
 * trapped inside ancestor stacking contexts.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { isImeComposingEvent } from '../shared/ime-guard.mjs'
import { CloseIcon, PlusIcon } from './uaw-icons.jsx'
import {
  clampPreviewZoom,
  formatZoomPercent,
  isSafePreviewImageSrc,
  PREVIEW_ZOOM_MAX,
  PREVIEW_ZOOM_MIN,
  PREVIEW_ZOOM_TOGGLE,
  stepPreviewZoom,
} from './uaw-image-preview.mjs'

function MinusIcon({ size = 14 }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M5 12h14" />
    </svg>
  )
}

export function UawImageLightbox({ image = null, onClose }) {
  const src = isSafePreviewImageSrc(image?.src) ? image.src.trim() : ''
  const name = typeof image?.name === 'string' ? image.name.trim() : ''

  const [scale, setScale] = useState(1)
  const [baseSize, setBaseSize] = useState(null)
  const [loadError, setLoadError] = useState(false)

  const closeBtnRef = useRef(null)
  const imgRef = useRef(null)
  const stageRef = useRef(null)
  const prevFocusRef = useRef(null)
  const scaleRef = useRef(scale)
  scaleRef.current = scale
  const baseSizeRef = useRef(baseSize)
  baseSizeRef.current = baseSize
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // Reset zoom/error state whenever the previewed image changes
  useEffect(() => {
    setScale(1)
    setBaseSize(null)
    setLoadError(false)
  }, [src])

  const captureBaseSize = useCallback(() => {
    if (baseSizeRef.current) return baseSizeRef.current
    const el = imgRef.current
    if (!el) return null
    const rect = el.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      const next = { width: rect.width, height: rect.height }
      baseSizeRef.current = next
      setBaseSize(next)
      return next
    }
    return null
  }, [])

  const applyScale = useCallback(
    (nextRaw) => {
      const next = clampPreviewZoom(nextRaw)
      if (next === 1) {
        setBaseSize(null)
        baseSizeRef.current = null
      } else {
        captureBaseSize()
      }
      setScale(next)
    },
    [captureBaseSize],
  )

  const zoomIn = useCallback(() => {
    applyScale(stepPreviewZoom(scaleRef.current, 1))
  }, [applyScale])

  const zoomOut = useCallback(() => {
    applyScale(stepPreviewZoom(scaleRef.current, -1))
  }, [applyScale])

  const resetZoom = useCallback(() => {
    applyScale(1)
  }, [applyScale])

  const toggleZoom = useCallback(() => {
    if (loadError) return
    if (scaleRef.current > 1.01) {
      resetZoom()
    } else {
      applyScale(PREVIEW_ZOOM_TOGGLE)
    }
  }, [applyScale, loadError, resetZoom])

  // Save/restore focus + capture-phase keyboard shortcuts (Esc / + / - / 0)
  useEffect(() => {
    if (!src) return undefined
    prevFocusRef.current = document.activeElement
    const rafId = requestAnimationFrame(() => {
      closeBtnRef.current?.focus?.()
    })

    const onKeyDown = (e) => {
      if (isImeComposingEvent(e)) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onCloseRef.current?.()
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        e.stopPropagation()
        zoomIn()
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault()
        e.stopPropagation()
        zoomOut()
      } else if (e.key === '0') {
        e.preventDefault()
        e.stopPropagation()
        resetZoom()
      }
    }

    const onResize = () => {
      if (scaleRef.current !== 1) {
        setBaseSize(null)
        baseSizeRef.current = null
        setScale(1)
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onResize)
    return () => {
      cancelAnimationFrame(rafId)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onResize)
      const prev = prevFocusRef.current
      prevFocusRef.current = null
      if (prev && typeof prev.focus === 'function' && prev.isConnected !== false) {
        try {
          prev.focus()
        } catch {}
      }
    }
  }, [src, zoomIn, zoomOut, resetZoom])

  // Ctrl/Cmd + wheel (and trackpad pinch) zoom with non-passive listener
  useEffect(() => {
    const stage = stageRef.current
    if (!src || !stage || loadError) return undefined
    const onWheel = (e) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const direction = e.deltaY < 0 ? 1 : -1
      applyScale(stepPreviewZoom(scaleRef.current, direction, 0.2))
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [src, loadError, applyScale])

  if (!src || typeof document === 'undefined' || !document.body) return null

  const isZoomed = scale > 1.01
  const imgStyle =
    scale !== 1 && baseSize
      ? {
          width: `${Math.round(baseSize.width * scale)}px`,
          height: `${Math.round(baseSize.height * scale)}px`,
          maxWidth: 'none',
          maxHeight: 'none',
        }
      : undefined

  const node = (
    <div
      className="uaw-img-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={name ? `图片预览：${name}` : '图片预览'}
      data-uaw-img-lightbox=""
      data-uaw-lightbox-scale={String(scale)}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.()
      }}
    >
      <div className="uaw-img-lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <span className="uaw-img-lightbox-caption" title={name || '图片预览'}>
          {name || '图片预览'}
        </span>
        <div className="uaw-img-lightbox-controls" role="group" aria-label="图片缩放控制">
          <button
            type="button"
            className="uaw-img-lightbox-btn"
            data-uaw-lightbox-zoom-out=""
            disabled={loadError || scale <= PREVIEW_ZOOM_MIN}
            aria-label="缩小"
            title="缩小 (-)"
            onClick={zoomOut}
          >
            <MinusIcon size={14} />
          </button>
          <button
            type="button"
            className="uaw-img-lightbox-zoom-val"
            data-uaw-lightbox-reset=""
            disabled={loadError || scale === 1}
            aria-label={`当前缩放 ${formatZoomPercent(scale)}，点击重置`}
            title="重置为适应窗口 (0)"
            onClick={resetZoom}
          >
            {formatZoomPercent(scale)}
          </button>
          <button
            type="button"
            className="uaw-img-lightbox-btn"
            data-uaw-lightbox-zoom-in=""
            disabled={loadError || scale >= PREVIEW_ZOOM_MAX}
            aria-label="放大"
            title="放大 (+)"
            onClick={zoomIn}
          >
            <PlusIcon size={14} />
          </button>
          <span className="uaw-img-lightbox-sep" aria-hidden="true" />
          <button
            ref={closeBtnRef}
            type="button"
            className="uaw-img-lightbox-close"
            data-uaw-lightbox-close=""
            aria-label="关闭图片预览"
            title="关闭 (Esc)"
            onClick={() => onClose?.()}
          >
            <CloseIcon size={16} />
          </button>
        </div>
      </div>

      <div
        ref={stageRef}
        className={'uaw-img-lightbox-stage' + (isZoomed ? ' is-zoomed' : '')}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose?.()
        }}
      >
        {loadError ? (
          <div className="uaw-img-lightbox-error" role="alert">
            无法加载该图片预览{name ? `：${name}` : ''}
          </div>
        ) : (
          <img
            ref={imgRef}
            src={src}
            alt={name || 'image'}
            className={'uaw-img-lightbox-img' + (isZoomed ? ' is-zoomed' : '')}
            style={imgStyle}
            draggable={false}
            title={isZoomed ? '点击还原适应窗口' : '点击放大查看'}
            onClick={(e) => {
              e.stopPropagation()
              toggleZoom()
            }}
            onError={() => setLoadError(true)}
          />
        )}
      </div>
    </div>
  )

  return createPortal(node, document.body)
}
