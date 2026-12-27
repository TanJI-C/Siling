/**
 * Image (incl. sandboxed SVG), Audio, Video & Binary fallback previews
 * for the Agent Workspace Right Inspector File Explorer.
 *
 * Reuses `UawImageLightbox`, `uaw-image-preview.mjs`, `formatFileSize`, and
 * `resolveCodeFileBadge` with zero extra runtime dependencies.
 */

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { formatFileSize } from './uaw-file-drop.mjs'
import {
  DownloadIcon,
  ExternalLinkIcon,
  FileIcon,
  FolderOpenIcon,
  ImageIcon,
  MaximizeIcon,
  MusicIcon,
  PlusIcon,
  VideoIcon,
} from './uaw-icons.jsx'
import { UawImageLightbox } from './uaw-image-lightbox.jsx'
import {
  clampPreviewZoom,
  formatZoomPercent,
  isSafePreviewImageSrc,
  PREVIEW_ZOOM_MAX,
  PREVIEW_ZOOM_MIN,
  stepPreviewZoom,
} from './uaw-image-preview.mjs'
import { isSafeDefaultOpenPath, resolveCodeFileBadge } from './uaw-inspector-helpers.mjs'

function MinusIcon({ size = 13 }) {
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

function CheckerGridIcon({ size = 13 }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="4" y="4" width="16" height="16" rx="2.5" />
      <rect x="4" y="4" width="8" height="8" fill="currentColor" fillOpacity={0.28} stroke="none" />
      <rect x="12" y="12" width="8" height="8" fill="currentColor" fillOpacity={0.28} stroke="none" />
    </svg>
  )
}

function formatExactBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return ''
  const human = formatFileSize(n)
  if (n < 1024) return human
  return `${human}（${n.toLocaleString('en-US')} bytes）`
}

function getFileExtLabel(fileName = '') {
  const clean = String(fileName || '').split(/[?#]/)[0]
  const dot = clean.lastIndexOf('.')
  if (dot <= 0) return 'FILE'
  return clean.slice(dot + 1).toUpperCase()
}

function MediaActionRow({
  downloadUrl = '',
  fileName = '',
  isLocal = true,
  canOpenDefault = false,
  onOpenDefault,
  onRevealInFinder,
  onRetry,
}) {
  return (
    <div className="uaw-media-actions">
      {onRetry && (
        <button type="button" className="uaw-tiny-btn is-accent" onClick={onRetry}>
          重试
        </button>
      )}
      {isLocal && canOpenDefault && onOpenDefault && (
        <button type="button" className="uaw-tiny-btn is-accent" onClick={onOpenDefault}>
          <ExternalLinkIcon size={11} />
          <span>用默认应用打开</span>
        </button>
      )}
      {isLocal && onRevealInFinder && (
        <button type="button" className="uaw-tiny-btn" onClick={onRevealInFinder}>
          <FolderOpenIcon size={11} />
          <span>在 Finder 中显示</span>
        </button>
      )}
      {downloadUrl && (
        <a
          className="uaw-tiny-btn uaw-media-link-btn"
          href={downloadUrl}
          download={fileName || undefined}
          rel="noreferrer"
        >
          <DownloadIcon size={11} />
          <span>下载</span>
        </a>
      )}
    </div>
  )
}

function AssetTooLargeCard({ preview, isLocal, onRevealInFinder, onOpenDefault }) {
  const maxLabel = preview?.assetMaxBytes ? formatFileSize(preview.assetMaxBytes) : '25 MB'
  const sizeLabel = formatExactBytes(preview?.size)
  return (
    <div className="uaw-media-stage">
      <div className="uaw-binary-card" role="status">
        <div className="uaw-binary-icon">
          <FileIcon size={24} />
        </div>
        <strong className="uaw-binary-name">{preview?.name || '文件'}</strong>
        <p className="uaw-binary-meta uaw-tabular">
          {sizeLabel || '未知大小'}
          {preview?.mimeType ? ` · ${preview.mimeType}` : ''}
        </p>
        <p className="uaw-binary-desc">
          远程文件超过内联预览上限（{maxLabel}），暂不自动拉取内容。
        </p>
        <MediaActionRow
          isLocal={isLocal}
          canOpenDefault={isLocal && isSafeDefaultOpenPath(preview?.path)}
          onOpenDefault={onOpenDefault}
          onRevealInFinder={onRevealInFinder}
        />
      </div>
    </div>
  )
}

export function UawImageFilePreview({
  preview,
  isLocal = true,
  onOpenDefault,
  onRevealInFinder,
  onMetaChange,
}) {
  const rawSrc = typeof preview?.assetUrl === 'string' ? preview.assetUrl.trim() : ''
  const src = isSafePreviewImageSrc(rawSrc) ? rawSrc : ''
  const [zoomMode, setZoomMode] = useState('fit') // 'fit' | 'fixed'
  const [zoomScale, setZoomScale] = useState(1)
  const [checker, setChecker] = useState(true)
  const [naturalSize, setNaturalSize] = useState(null)
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 })
  const [loadError, setLoadError] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [lightboxOpen, setLightboxOpen] = useState(false)

  const stageRef = useRef(null)
  const onMetaChangeRef = useRef(onMetaChange)
  onMetaChangeRef.current = onMetaChange

  useEffect(() => {
    setZoomMode('fit')
    setZoomScale(1)
    setNaturalSize(null)
    setLoadError(false)
    setLightboxOpen(false)
  }, [src])

  useLayoutEffect(() => {
    const el = stageRef.current
    if (!el) return undefined
    const sync = () => {
      setStageSize({ width: el.clientWidth, height: el.clientHeight })
    }
    sync()
    if (typeof ResizeObserver === 'undefined') return undefined
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [src, loadError])

  const fitScale = (() => {
    if (!naturalSize?.width || !naturalSize?.height) return 1
    const availW = Math.max(80, stageSize.width - 32)
    const availH = Math.max(80, stageSize.height - 32)
    const raw = Math.min(1, availW / naturalSize.width, availH / naturalSize.height)
    return raw > 0 && Number.isFinite(raw) ? raw : 1
  })()

  const activeScale = zoomMode === 'fit' ? fitScale : zoomScale
  const activeScaleRef = useRef(activeScale)
  activeScaleRef.current = activeScale

  const applyFixedScale = useCallback((raw) => {
    setZoomMode('fixed')
    setZoomScale(clampPreviewZoom(raw))
  }, [])

  const stepZoom = useCallback(
    (dir) => {
      applyFixedScale(stepPreviewZoom(activeScaleRef.current, dir))
    },
    [applyFixedScale],
  )

  useEffect(() => {
    const stage = stageRef.current
    if (!stage || !src || loadError) return undefined
    const onWheel = (e) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const dir = e.deltaY < 0 ? 1 : -1
      applyFixedScale(stepPreviewZoom(activeScaleRef.current, dir, 0.2))
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [src, loadError, applyFixedScale])

  if (preview?.assetTooLarge) {
    return (
      <AssetTooLargeCard
        preview={preview}
        isLocal={isLocal}
        onOpenDefault={onOpenDefault}
        onRevealInFinder={onRevealInFinder}
      />
    )
  }

  const canOpenDefault = isLocal && isSafeDefaultOpenPath(preview?.path)
  const imgSrc = src && reloadNonce > 0 ? `${src}${src.includes('?') ? '&' : '?'}r=${reloadNonce}` : src
  const hasNatural = Boolean(naturalSize?.width && naturalSize?.height)
  const imgStyle =
    zoomMode === 'fixed' && hasNatural
      ? {
          width: `${Math.max(1, Math.round(naturalSize.width * zoomScale))}px`,
          height: `${Math.max(1, Math.round(naturalSize.height * zoomScale))}px`,
          maxWidth: 'none',
          maxHeight: 'none',
        }
      : undefined
  const sizeText = typeof preview?.size === 'number' ? formatFileSize(preview.size) : ''

  return (
    <div className="uaw-img-preview-wrap" data-uaw-image-preview="">
      <div className="uaw-img-preview-bar" role="toolbar" aria-label="图片预览工具栏">
        <div className="uaw-img-bar-group">
          <button
            type="button"
            className="uaw-pdf-btn"
            aria-label="缩小图片"
            title="缩小"
            disabled={!src || loadError || (zoomMode === 'fixed' && zoomScale <= PREVIEW_ZOOM_MIN)}
            onClick={() => stepZoom(-1)}
          >
            <MinusIcon size={12} />
          </button>
          <button
            type="button"
            className="uaw-pdf-btn uaw-img-zoom-readout uaw-tabular"
            data-uaw-image-zoom-toggle=""
            disabled={!src || loadError}
            title={zoomMode === 'fit' ? `切换实际大小 100%（当前适应窗口 ${formatZoomPercent(fitScale)}）` : '切换适应窗口'}
            onClick={() => {
              if (zoomMode === 'fit') {
                applyFixedScale(1)
              } else {
                setZoomMode('fit')
                setZoomScale(1)
              }
            }}
          >
            {zoomMode === 'fit' ? '适应' : formatZoomPercent(zoomScale)}
          </button>
          <button
            type="button"
            className="uaw-pdf-btn"
            aria-label="放大图片"
            title="放大"
            disabled={!src || loadError || (zoomMode === 'fixed' && zoomScale >= PREVIEW_ZOOM_MAX)}
            onClick={() => stepZoom(1)}
          >
            <PlusIcon size={12} />
          </button>
          {hasNatural && (
            <button
              type="button"
              className={'uaw-pdf-btn' + (zoomMode === 'fixed' && Math.abs(zoomScale - 1) < 0.01 ? ' is-active' : '')}
              data-uaw-image-actual=""
              disabled={loadError}
              title="按实际像素 1:1 查看"
              onClick={() => applyFixedScale(1)}
            >
              1:1
            </button>
          )}
        </div>

        <div className="uaw-img-bar-group">
          <button
            type="button"
            className={'uaw-pdf-btn' + (checker ? ' is-active' : '')}
            data-uaw-image-checker=""
            aria-pressed={checker}
            title={checker ? '切换纯色背景' : '切换透明棋盘格背景'}
            onClick={() => setChecker((v) => !v)}
          >
            <CheckerGridIcon size={12} />
          </button>
          <button
            type="button"
            className="uaw-pdf-btn"
            data-uaw-image-lightbox-btn=""
            disabled={!src || loadError}
            title="全屏灯箱预览"
            aria-label="全屏灯箱预览"
            onClick={() => setLightboxOpen(true)}
          >
            <MaximizeIcon size={12} />
          </button>
        </div>

        <div className="uaw-img-bar-meta uaw-tabular">
          {hasNatural && (
            <span data-uaw-image-dims="">
              {naturalSize.width} × {naturalSize.height}
            </span>
          )}
          {sizeText && <span>{sizeText}</span>}
        </div>
      </div>

      <div
        ref={stageRef}
        className={'uaw-img-preview-stage' + (checker ? ' is-checker' : '')}
      >
        {!src || loadError ? (
          <div className="uaw-media-error-card" role="alert">
            <ImageIcon size={22} className="uaw-media-err-ic" />
            <p>
              {!src
                ? '无法生成该图片的安全预览链接。'
                : `浏览器无法解码此图片格式（${getFileExtLabel(preview?.name)}），可尝试用系统默认应用打开或下载查看。`}
            </p>
            <MediaActionRow
              downloadUrl={preview?.downloadUrl || ''}
              fileName={preview?.name || ''}
              isLocal={isLocal}
              canOpenDefault={canOpenDefault}
              onOpenDefault={onOpenDefault}
              onRevealInFinder={onRevealInFinder}
              onRetry={
                src
                  ? () => {
                      setLoadError(false)
                      setReloadNonce((n) => n + 1)
                    }
                  : undefined
              }
            />
          </div>
        ) : (
          <img
            src={imgSrc}
            alt={preview?.name || 'image preview'}
            className={'uaw-img-preview-img' + (zoomMode === 'fixed' ? ' is-fixed' : '')}
            style={imgStyle}
            draggable={false}
            title="点击全屏放大查看（Ctrl/Cmd + 滚轮缩放）"
            onLoad={(e) => {
              const el = e.currentTarget
              const dims = { width: el.naturalWidth || 0, height: el.naturalHeight || 0 }
              setNaturalSize(dims)
              onMetaChangeRef.current?.(dims)
            }}
            onError={() => setLoadError(true)}
            onClick={() => setLightboxOpen(true)}
          />
        )}
      </div>

      <UawImageLightbox
        image={lightboxOpen && src && !loadError ? { src: imgSrc, name: preview?.name || '' } : null}
        onClose={() => setLightboxOpen(false)}
      />
    </div>
  )
}

export function UawAudioFilePreview({ preview, isLocal = true, onOpenDefault, onRevealInFinder }) {
  const [loadError, setLoadError] = useState(false)
  const src = typeof preview?.assetUrl === 'string' ? preview.assetUrl.trim() : ''

  useEffect(() => {
    setLoadError(false)
  }, [src])

  if (preview?.assetTooLarge) {
    return (
      <AssetTooLargeCard
        preview={preview}
        isLocal={isLocal}
        onOpenDefault={onOpenDefault}
        onRevealInFinder={onRevealInFinder}
      />
    )
  }

  const canOpenDefault = isLocal && isSafeDefaultOpenPath(preview?.path)
  const extLabel = getFileExtLabel(preview?.name)
  const sizeText = formatExactBytes(preview?.size)

  return (
    <div className="uaw-media-stage" data-uaw-audio-preview="">
      <div className="uaw-binary-card is-audio">
        <div className="uaw-binary-icon is-audio">
          <MusicIcon size={24} />
        </div>
        <strong className="uaw-binary-name">{preview?.name || '音频文件'}</strong>
        <p className="uaw-binary-meta uaw-tabular">
          {extLabel}
          {sizeText ? ` · ${sizeText}` : ''}
        </p>
        {!src || loadError ? (
          <p className="uaw-binary-desc" role="alert">
            当前浏览器暂不支持播放此音频编码，请用系统默认应用打开或下载。
          </p>
        ) : (
          <audio
            controls
            preload="metadata"
            src={src}
            className="uaw-audio-player"
            onError={() => setLoadError(true)}
          >
            当前浏览器不支持音频播放。
          </audio>
        )}
        <MediaActionRow
          downloadUrl={preview?.downloadUrl || ''}
          fileName={preview?.name || ''}
          isLocal={isLocal}
          canOpenDefault={canOpenDefault}
          onOpenDefault={onOpenDefault}
          onRevealInFinder={onRevealInFinder}
        />
      </div>
    </div>
  )
}

export function UawVideoFilePreview({ preview, isLocal = true, onOpenDefault, onRevealInFinder }) {
  const [loadError, setLoadError] = useState(false)
  const [videoDims, setVideoDims] = useState(null)
  const src = typeof preview?.assetUrl === 'string' ? preview.assetUrl.trim() : ''

  useEffect(() => {
    setLoadError(false)
    setVideoDims(null)
  }, [src])

  if (preview?.assetTooLarge) {
    return (
      <AssetTooLargeCard
        preview={preview}
        isLocal={isLocal}
        onOpenDefault={onOpenDefault}
        onRevealInFinder={onRevealInFinder}
      />
    )
  }

  const canOpenDefault = isLocal && isSafeDefaultOpenPath(preview?.path)
  const extLabel = getFileExtLabel(preview?.name)
  const sizeText = formatFileSize(preview?.size)

  return (
    <div className="uaw-media-stage is-video" data-uaw-video-preview="">
      {!src || loadError ? (
        <div className="uaw-binary-card" role="alert">
          <div className="uaw-binary-icon is-video">
            <VideoIcon size={24} />
          </div>
          <strong className="uaw-binary-name">{preview?.name || '视频文件'}</strong>
          <p className="uaw-binary-meta uaw-tabular">
            {extLabel}
            {sizeText ? ` · ${sizeText}` : ''}
          </p>
          <p className="uaw-binary-desc">
            当前浏览器暂不支持内联解码此视频格式，请用系统默认应用打开或下载查看。
          </p>
          <MediaActionRow
            downloadUrl={preview?.downloadUrl || ''}
            fileName={preview?.name || ''}
            isLocal={isLocal}
            canOpenDefault={canOpenDefault}
            onOpenDefault={onOpenDefault}
            onRevealInFinder={onRevealInFinder}
          />
        </div>
      ) : (
        <div className="uaw-video-frame">
          <video
            controls
            playsInline
            preload="metadata"
            src={src}
            className="uaw-video-player"
            onLoadedMetadata={(e) => {
              const el = e.currentTarget
              if (el.videoWidth && el.videoHeight) {
                setVideoDims({ width: el.videoWidth, height: el.videoHeight })
              }
            }}
            onError={() => setLoadError(true)}
          >
            当前浏览器不支持视频播放。
          </video>
          <div className="uaw-video-meta-bar uaw-tabular">
            <span>
              {extLabel}
              {videoDims ? ` · ${videoDims.width} × ${videoDims.height}` : ''}
              {sizeText ? ` · ${sizeText}` : ''}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

export function UawBinaryFileCard({ preview, isLocal = true, onOpenDefault, onRevealInFinder }) {
  const badge = resolveCodeFileBadge(preview?.name || '')
  const canOpenDefault = isLocal && isSafeDefaultOpenPath(preview?.path)
  const extLabel = getFileExtLabel(preview?.name)
  const sizeText = formatExactBytes(preview?.size)

  return (
    <div className="uaw-media-stage" data-uaw-binary-preview="">
      <div className="uaw-binary-card">
        <div className={'uaw-binary-icon' + (badge.tone && badge.tone !== 'default' ? ` is-tone-${badge.tone}` : '')}>
          {badge.tag ? (
            <span className="uaw-binary-ext-tag">{badge.tag}</span>
          ) : (
            <FileIcon size={24} />
          )}
        </div>
        <strong className="uaw-binary-name">{preview?.name || '二进制文件'}</strong>
        <p className="uaw-binary-meta uaw-tabular">
          {extLabel}
          {sizeText ? ` · ${sizeText}` : ''}
          {preview?.mimeType && preview.mimeType !== 'application/octet-stream'
            ? ` · ${preview.mimeType}`
            : ''}
        </p>
        <p className="uaw-binary-desc">此文件格式暂不支持内联预览。</p>
        <MediaActionRow
          downloadUrl={preview?.assetTooLarge ? '' : preview?.downloadUrl || ''}
          fileName={preview?.name || ''}
          isLocal={isLocal}
          canOpenDefault={canOpenDefault}
          onOpenDefault={onOpenDefault}
          onRevealInFinder={onRevealInFinder}
        />
      </div>
    </div>
  )
}
