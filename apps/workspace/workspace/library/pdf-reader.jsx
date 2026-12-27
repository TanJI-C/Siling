import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getDocument, PDFWorker, TextLayer } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { DocumentDialog } from '../shell/workbench.jsx'
import { createImeCompositionTracker } from '../shared/ime-guard.mjs'
import {
  findBestBlockForSelection,
  findMatchingBlocks,
  findMatchingSpanIndices,
  normalizePdfSelection,
} from './pdf-match.mjs'
import { createPdfRenderScheduler } from './pdf-scheduler.mjs'
import {
  BASE_PDF_SCALE as BASE_SCALE,
  captureScrollAnchor,
  computeEffectiveZoomScale,
  computeRestoredScrollPosition,
  computeSteppedZoomScale,
  computeWheelZoomScale,
} from './pdf-zoom.mjs'

const MAX_CANVAS_PIXELS = 8_388_608
const MAX_RENDER_DPR = 2
const EXCERPT_LIMIT = 4000
const INTERACTION_SETTLE_MS = 140
const EMPTY_RECTS = Object.freeze([])

const workerCodeCache = new Map()
const binaryAssetCache = new Map()
let sharedWorkerEntry = null

async function fetchWorkerCode(binding) {
  if (!workerCodeCache.has(binding)) {
    const url =
      'api/siling.pdfjs-asset?' +
      new URLSearchParams({ session: binding, kind: 'worker', file: 'pdf.worker.min.mjs' })
    const promise = fetch(url)
      .then((res) => {
        if (!res.ok) throw Error(`加载 PDF.js Worker 失败（HTTP ${res.status}）`)
        return res.text()
      })
      .catch((err) => {
        workerCodeCache.delete(binding)
        throw err
      })
    workerCodeCache.set(binding, promise)
  }
  return workerCodeCache.get(binding)
}

function teardownWorkerEntry(entry) {
  if (!entry) return
  entry.broken = true
  if (sharedWorkerEntry === entry) sharedWorkerEntry = null
  try {
    entry.bridge?.destroy?.()
  } catch {}
  try {
    entry.nativeWorker?.terminate?.()
  } catch {}
  try {
    if (entry.blobUrl) URL.revokeObjectURL(entry.blobUrl)
  } catch {}
}

async function acquireSharedWorker(binding, signal) {
  if (sharedWorkerEntry && !sharedWorkerEntry.broken && sharedWorkerEntry.binding === binding) {
    return sharedWorkerEntry
  }
  const workerCode = await fetchWorkerCode(binding)
  signal?.throwIfAborted?.()
  if (sharedWorkerEntry && !sharedWorkerEntry.broken && sharedWorkerEntry.binding === binding) {
    return sharedWorkerEntry
  }
  if (sharedWorkerEntry) {
    teardownWorkerEntry(sharedWorkerEntry)
  }

  const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }))
  const nativeWorker = new Worker(blobUrl, { type: 'module', name: 'library-pdfjs' })
  const entry = {
    binding,
    blobUrl,
    nativeWorker,
    bridge: null,
    broken: false,
    errorListeners: new Set(),
  }

  const handleWorkerFailure = (evt) => {
    if (entry.broken) return
    const detail = evt?.message || 'PDF.js Worker 运行异常'
    const err = new Error(`PDF 渲染引擎启动失败：${detail}`)
    const listeners = [...entry.errorListeners]
    entry.errorListeners.clear()
    teardownWorkerEntry(entry)
    for (const fn of listeners) {
      try {
        fn(err)
      } catch {}
    }
  }
  nativeWorker.addEventListener('error', handleWorkerFailure)
  nativeWorker.addEventListener('messageerror', handleWorkerFailure)

  try {
    entry.bridge = PDFWorker.create({ port: nativeWorker })
    sharedWorkerEntry = entry
    return entry
  } catch (err) {
    teardownWorkerEntry(entry)
    throw err
  }
}

function createBinaryDataFactory(binding) {
  return class LibraryPdfBinaryDataFactory {
    async fetch({ kind, filename }) {
      const key = `${kind}/${filename}`
      if (!binaryAssetCache.has(key)) {
        const url =
          'api/siling.pdfjs-asset?' +
          new URLSearchParams({ session: binding, kind, file: filename })
        const p = fetch(url)
          .then((res) => {
            if (!res.ok) throw Error(`PDF.js 资源加载失败: ${key}`)
            return res.arrayBuffer()
          })
          .then((buf) => new Uint8Array(buf))
          .catch((err) => {
            binaryAssetCache.delete(key)
            throw err
          })
        binaryAssetCache.set(key, p)
      }
      const bytes = await binaryAssetCache.get(key)
      return bytes.slice()
    }
  }
}

async function openPdfDocument(pdfUrl, binding, signal) {
  const [pdfRes, workerEntry] = await Promise.all([
    fetch(pdfUrl, { signal }),
    acquireSharedWorker(binding, signal),
  ])
  if (!pdfRes.ok) {
    let msg = `无法加载 PDF（HTTP ${pdfRes.status}）`
    try {
      const body = await pdfRes.json()
      if (body?.error) msg = body.error
    } catch {}
    throw Error(msg)
  }
  const bytes = new Uint8Array(await pdfRes.arrayBuffer())
  signal.throwIfAborted()

  let loadingTask = null
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    try {
      await loadingTask?.destroy?.()
    } catch {}
  }

  let onWorkerFail = null
  let onAbort = null
  try {
    loadingTask = getDocument({
      data: bytes,
      worker: workerEntry.bridge,
      BinaryDataFactory: createBinaryDataFactory(binding),
      cMapPacked: true,
      useWorkerFetch: false,
      enableXfa: false,
      stopAtErrors: false,
    })

    const workerGuard = new Promise((_, reject) => {
      if (workerEntry.broken) {
        reject(new Error('PDF 渲染引擎已异常中止，请重试'))
        return
      }
      onWorkerFail = (err) => reject(err)
      workerEntry.errorListeners.add(onWorkerFail)
    })
    const abortGuard = new Promise((_, reject) => {
      if (signal.aborted) {
        reject(signal.reason || new DOMException('Aborted', 'AbortError'))
        return
      }
      onAbort = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'))
      signal.addEventListener('abort', onAbort, { once: true })
    })

    const doc = await Promise.race([loadingTask.promise, workerGuard, abortGuard])
    if (signal.aborted) {
      await dispose()
      signal.throwIfAborted()
    }
    return { doc, dispose }
  } catch (err) {
    await dispose()
    throw err
  } finally {
    if (onWorkerFail) workerEntry.errorListeners.delete(onWorkerFail)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

function getPageRectsForCitation(pageEntry, citation) {
  if (!citation) return { rects: [], matchedBlocks: [], mode: 'none' }
  const blocks = pageEntry?.blocks || []
  let matchedBlocks = []
  let mode = 'page'

  if (citation.blocks?.length && blocks.length) {
    const wanted = new Set(citation.blocks)
    matchedBlocks = blocks.filter((item) => wanted.has(item.b))
    if (matchedBlocks.length) mode = 'bbox'
  }
  if (!matchedBlocks.length && citation.quote && blocks.length) {
    const found = findMatchingBlocks(blocks, citation.quote)
    if (found?.blocks?.length) {
      const wanted = new Set(found.blocks)
      matchedBlocks = blocks.filter((item) => wanted.has(item.b))
      if (matchedBlocks.length) mode = 'fuzzy-block'
    }
  }
  const rects = []
  for (const item of matchedBlocks) {
    if (Array.isArray(item.lines) && item.lines.length > 0 && item.lines.length <= 24) {
      for (const r of item.lines) rects.push(r)
    } else if (Array.isArray(item.bbox) && item.bbox.length === 4) {
      rects.push(item.bbox)
    }
  }
  return { rects, matchedBlocks, mode }
}

const PdfPage = React.memo(function PdfPage({
  doc,
  scheduler,
  pageNumber,
  pageMeta,
  defaultPageSize,
  zoomMode,
  zoomScale,
  renderZoomScale,
  containerWidth,
  renderContainerWidth,
  renderTier,
  highlightRects,
  highlightQuote,
  searchRects,
  activeSearchRects = EMPTY_RECTS,
  pageFlash,
  onMeasureFirstPage,
  registerNode,
}) {
  const hostRef = useRef(null)
  const canvasRef = useRef(null)
  const textHostRef = useRef(null)
  const textItemsRef = useRef({ divs: [], strs: [] })
  const textLayerRef = useRef(null)
  const renderedKeyRef = useRef(null)
  const displayWidthRef = useRef(680)

  const [status, setStatus] = useState('idle') // idle | ready | error
  const [errorMsg, setErrorMsg] = useState('')
  const [intrinsicSize, setIntrinsicSize] = useState(() =>
    pageMeta?.width && pageMeta?.height
      ? { width: pageMeta.width * BASE_SCALE, height: pageMeta.height * BASE_SCALE }
      : null,
  )
  const [textVersion, setTextVersion] = useState(0)

  useEffect(() => {
    if (pageMeta?.width > 0 && pageMeta?.height > 0) {
      const w = pageMeta.width * BASE_SCALE
      const h = pageMeta.height * BASE_SCALE
      setIntrinsicSize((prev) =>
        prev && Math.abs(prev.width - w) < 1 && Math.abs(prev.height - h) < 1 ? prev : { width: w, height: h },
      )
    }
  }, [pageMeta])

  useEffect(() => {
    registerNode(pageNumber, hostRef.current)
    return () => registerNode(pageNumber, null)
  }, [pageNumber, registerNode])

  const baseSize = intrinsicSize || defaultPageSize

  const displayWidth = useMemo(() => {
    const avail = Math.max(260, (containerWidth || 680) - 32)
    if (zoomMode === 'fit-width') return Math.round(avail)
    return Math.round(baseSize.width * zoomScale)
  }, [containerWidth, zoomMode, zoomScale, baseSize])

  const displayHeight = useMemo(() => {
    return Math.round((displayWidth * baseSize.height) / Math.max(1, baseSize.width))
  }, [displayWidth, baseSize])

  displayWidthRef.current = displayWidth

  const targetFitWidth = Math.max(260, Math.round((renderContainerWidth || 680) - 32))
  const renderKey =
    zoomMode === 'fit-width'
      ? `fw:${Math.round(targetFitWidth / 24)}`
      : `fx:${Math.round(renderZoomScale * 20)}`

  const evictPage = useCallback(() => {
    const c = canvasRef.current
    if (c) {
      c.width = 0
      c.height = 0
    }
    try {
      textLayerRef.current?.layer?.cancel?.()
    } catch {}
    textLayerRef.current = null
    textItemsRef.current = { divs: [], strs: [] }
    if (textHostRef.current) textHostRef.current.replaceChildren()
    renderedKeyRef.current = null
    setStatus('idle')
  }, [])

  // Reset rendered state when document changes
  useEffect(() => {
    evictPage()
    setErrorMsg('')
  }, [doc, evictPage])

  // Unmount cleanup
  useEffect(() => {
    return () => {
      scheduler?.cancel(pageNumber)
      scheduler?.unmarkRendered(pageNumber)
      scheduler?.setPinned(pageNumber, false)
      evictPage()
    }
  }, [scheduler, pageNumber, evictPage])

  useEffect(() => {
    if (!scheduler) return
    const isPinned = renderTier >= 0
    scheduler.setPinned(pageNumber, isPinned)
    if (!isPinned || !doc) {
      scheduler.cancel(pageNumber)
      return
    }
    if (renderedKeyRef.current === renderKey && textLayerRef.current) {
      scheduler.markRendered(pageNumber, evictPage)
      return
    }

    scheduler.schedule(
      pageNumber,
      renderTier,
      async (signal) => {
        if (signal.aborted) return
        let page = null
        let renderTask = null
        let nextTextLayer = null
        let offscreen = null
        const onAbort = () => {
          try {
            renderTask?.cancel?.()
          } catch {}
          try {
            nextTextLayer?.cancel?.()
          } catch {}
        }
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          page = await doc.getPage(pageNumber)
          if (signal.aborted) return
          const viewport = page.getViewport({ scale: BASE_SCALE })
          setIntrinsicSize((prev) =>
            prev && Math.abs(prev.width - viewport.width) < 1 && Math.abs(prev.height - viewport.height) < 1
              ? prev
              : { width: viewport.width, height: viewport.height },
          )
          if (pageNumber === 1) {
            onMeasureFirstPage?.(viewport.width, viewport.height)
          }

          const dpr = Math.min(MAX_RENDER_DPR, Math.max(1, window.devicePixelRatio || 1))
          const actualZoom = zoomMode === 'fit-width' ? targetFitWidth / viewport.width : renderZoomScale
          const desiredRatio = dpr * Math.max(0.5, actualZoom)
          const maxRatio = Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, viewport.width * viewport.height))
          const ratio = Math.min(desiredRatio, maxRatio)
          const pixelW = Math.max(1, Math.floor(viewport.width * ratio))
          const pixelH = Math.max(1, Math.floor(viewport.height * ratio))

          const targetCanvas = canvasRef.current
          if (!targetCanvas) return

          const isInitialPaint = renderedKeyRef.current === null
          let drawTarget
          if (isInitialPaint) {
            targetCanvas.width = pixelW
            targetCanvas.height = pixelH
            drawTarget = targetCanvas
          } else {
            offscreen = document.createElement('canvas')
            offscreen.width = pixelW
            offscreen.height = pixelH
            drawTarget = offscreen
          }

          renderTask = page.render({
            canvas: drawTarget,
            viewport,
            transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
          })
          await renderTask.promise

          if (signal.aborted) {
            if (offscreen) {
              offscreen.width = 0
              offscreen.height = 0
              offscreen = null
            } else if (isInitialPaint && renderedKeyRef.current === null) {
              targetCanvas.width = 0
              targetCanvas.height = 0
            }
            return
          }

          if (offscreen) {
            const ctx2d = targetCanvas.getContext('2d')
            if (ctx2d) {
              targetCanvas.width = offscreen.width
              targetCanvas.height = offscreen.height
              ctx2d.drawImage(offscreen, 0, 0)
            }
            offscreen.width = 0
            offscreen.height = 0
            offscreen = null
          }

          renderedKeyRef.current = renderKey
          setStatus('ready')
          setErrorMsg('')
          scheduler.markRendered(pageNumber, evictPage)

          // Build TextLayer right after canvas paint so first paint is never delayed by DOM spans
          if (!textLayerRef.current && textHostRef.current && !signal.aborted) {
            const detachedContainer = document.createElement('div')
            detachedContainer.className = 'textLayer'
            detachedContainer.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit))
            detachedContainer.style.setProperty('--scale-round-x', '1px')
            detachedContainer.style.setProperty('--scale-round-y', '1px')
            detachedContainer.style.width = `${viewport.width}px`
            detachedContainer.style.height = `${viewport.height}px`

            nextTextLayer = new TextLayer({
              textContentSource: page.streamTextContent({ includeMarkedContent: true }),
              container: detachedContainer,
              viewport,
            })
            await nextTextLayer.render()
            if (signal.aborted) {
              nextTextLayer.cancel?.()
              return
            }
            const endOfContent = document.createElement('div')
            endOfContent.className = 'endOfContent'
            detachedContainer.append(endOfContent)

            if (textHostRef.current && !textLayerRef.current) {
              textHostRef.current.replaceChildren(detachedContainer)
              textLayerRef.current = { layer: nextTextLayer, container: detachedContainer, viewport }
              textItemsRef.current = {
                divs: nextTextLayer.textDivs || [],
                strs: nextTextLayer.textContentItemsStr || [],
              }
              const hostW = textHostRef.current.getBoundingClientRect().width || displayWidthRef.current
              detachedContainer.style.scale = String(hostW / viewport.width)
              setTextVersion((v) => v + 1)
            }
          }
        } catch (err) {
          if (offscreen) {
            offscreen.width = 0
            offscreen.height = 0
            offscreen = null
          }
          if (signal.aborted || err?.name === 'RenderingCancelledException') {
            if (renderedKeyRef.current === null && canvasRef.current) {
              canvasRef.current.width = 0
              canvasRef.current.height = 0
            }
            return
          }
          setStatus('error')
          setErrorMsg(err?.message || '页面渲染失败')
        } finally {
          signal.removeEventListener('abort', onAbort)
          try {
            page?.cleanup?.()
          } catch {}
        }
      },
      renderKey,
    )
  }, [
    doc,
    scheduler,
    pageNumber,
    renderTier,
    renderKey,
    zoomMode,
    targetFitWidth,
    renderZoomScale,
    evictPage,
    onMeasureFirstPage,
  ])

  // Keep TextLayer scale synced with displayed sheet width without per-page ResizeObservers
  useLayoutEffect(() => {
    const entry = textLayerRef.current
    if (!entry || !textHostRef.current) return
    const w = textHostRef.current.getBoundingClientRect().width || displayWidth
    if (w > 0 && entry.viewport?.width > 0) {
      entry.container.style.scale = String(w / entry.viewport.width)
    }
  }, [textVersion, displayWidth])

  // Apply quote-level TextLayer span highlights whenever highlightQuote or textVersion updates
  useEffect(() => {
    const { divs, strs } = textItemsRef.current
    if (!divs.length) return
    for (const el of divs) el?.classList?.remove('pdf-cite-span')
    if (!highlightQuote) return
    const indices = findMatchingSpanIndices(strs, highlightQuote)
    for (const idx of indices) {
      divs[idx]?.classList?.add('pdf-cite-span')
    }
  }, [highlightQuote, textVersion])

  return (
    <div
      ref={hostRef}
      className={'pdf-page' + (pageFlash ? ' pdf-page-flash' : '')}
      data-pdf-page={pageNumber}
      style={{ width: displayWidth + 'px', height: displayHeight + 'px' }}
    >
      {status !== 'ready' && (
        <div className="pdf-page-placeholder" aria-label={`第 ${pageNumber} 页加载中`}>
          {status === 'error' ? <span className="lw-error">{errorMsg}</span> : <span>第 {pageNumber} 页</span>}
        </div>
      )}
      <div className="pdf-sheet" hidden={status !== 'ready'}>
        <canvas ref={canvasRef} className="pdf-canvas" aria-label={`PDF 第 ${pageNumber} 页`} />
        <div className="pdf-overlay-layer" aria-hidden="true">
          {searchRects.map((rect, i) => (
            <div
              key={'s-' + i}
              className="pdf-search-box"
              style={{
                left: rect[0] * 100 + '%',
                top: rect[1] * 100 + '%',
                width: Math.max(0.4, (rect[2] - rect[0]) * 100) + '%',
                height: Math.max(0.8, (rect[3] - rect[1]) * 100) + '%',
              }}
            />
          ))}
          {activeSearchRects.map((rect, i) => (
            <div
              key={'sa-' + i}
              className="pdf-search-box is-active"
              style={{
                left: rect[0] * 100 + '%',
                top: rect[1] * 100 + '%',
                width: Math.max(0.4, (rect[2] - rect[0]) * 100) + '%',
                height: Math.max(0.8, (rect[3] - rect[1]) * 100) + '%',
              }}
            />
          ))}
          {highlightRects.map((rect, i) => (
            <div
              key={'c-' + i}
              className="pdf-cite-box"
              style={{
                left: Math.max(0, rect[0] * 100 - 0.4) + '%',
                top: Math.max(0, rect[1] * 100 - 0.2) + '%',
                width: Math.min(100, (rect[2] - rect[0]) * 100 + 0.8) + '%',
                height: Math.min(100, (rect[3] - rect[1]) * 100 + 0.4) + '%',
              }}
            />
          ))}
        </div>
        <div
          ref={textHostRef}
          className="pdf-text-host"
          data-pdf-text
          onMouseDown={(e) => {
            e.currentTarget.querySelector('.textLayer')?.classList.add('selecting')
          }}
          onMouseUp={(e) => {
            e.currentTarget.querySelector('.textLayer')?.classList.remove('selecting')
          }}
        />
      </div>
      <span className="pdf-page-badge" aria-hidden="true">
        {pageNumber}
      </span>
    </div>
  )
})

export function PdfBindDialog({ open, close, call, binding, paperId, src, onBound }) {
  const [query, setQuery] = useState('')
  const [candidates, setCandidates] = useState(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [urlInput, setUrlInput] = useState(src?.downloadUrl || '')
  const fileRef = useRef(null)

  const loadCandidates = useCallback(
    async (q = '') => {
      setLoading(true)
      setError('')
      try {
        const res = await call('pdfCandidates', { query: q })
        setCandidates(res)
        if (!urlInput && res.downloadUrl) setUrlInput(res.downloadUrl)
      } catch (e) {
        setError(e.message)
      } finally {
        setLoading(false)
      }
    },
    [call],
  )

  useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => {
      void loadCandidates(query)
    }, query ? 180 : 0)
    return () => clearTimeout(timer)
  }, [open, query, loadCandidates])

  if (!open) return null

  async function bindLocal(path) {
    setBusy('bind:' + path)
    setError('')
    try {
      await call('pdfBind', { path })
      await onBound()
      close()
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy('')
    }
  }

  async function clearManual() {
    setBusy('clear')
    setError('')
    try {
      await call('pdfBind', { clear: true })
      await onBound()
      close()
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy('')
    }
  }

  async function uploadFile(file) {
    if (!file) return
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
      setError('请选择 PDF 文件（.pdf）')
      return
    }
    setBusy('upload')
    setError('')
    try {
      const url =
        'api/siling.paper-pdf-upload?' +
        new URLSearchParams({ session: binding, paper: paperId, name: file.name })
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/pdf' },
        body: file,
      })
      const data = await res.json()
      if (!res.ok) throw Error(data.error || '上传 PDF 失败')
      await onBound()
      close()
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy('')
    }
  }

  async function downloadRemote(e) {
    e.preventDefault()
    setBusy('download')
    setError('')
    try {
      await call('pdfDownload', { url: urlInput.trim() })
      await onBound()
      close()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy('')
    }
  }

  return (
    <DocumentDialog title="绑定论文 PDF" label="绑定论文 PDF" closeLabel="关闭" close={close}>
      <div className="pdf-bind-dialog">
        {src?.pdfPath && (
          <div className="pdf-bind-current">
            <div>
              <small>当前已绑定（{src.pdfSource === 'manual' ? '手动绑定' : src.pdfSource === 'auto' ? '自动匹配' : src.pdfSource}）</small>
              <code>{src.pdfPath}</code>
            </div>
            {src.pdfSource === 'manual' && (
              <button type="button" disabled={!!busy} onClick={clearManual}>
                恢复自动匹配
              </button>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="lw-error">
            {error}
          </p>
        )}

        <section className="pdf-bind-section">
          <h3>方式 1：上传本地 PDF</h3>
          <div
            className="pdf-dropzone"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault()
              const file = e.dataTransfer?.files?.[0]
              if (file) void uploadFile(file)
            }}
          >
            <input
              ref={fileRef}
              type="file"
              accept=".pdf,application/pdf"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0]
                if (file) void uploadFile(file)
                e.target.value = ''
              }}
            />
            <span>将 PDF 拖到这里，或</span>
            <button type="button" className="lw-primary" disabled={!!busy} onClick={() => fileRef.current?.click()}>
              {busy === 'upload' ? '上传中…' : '选择本地 PDF'}
            </button>
          </div>
        </section>

        <section className="pdf-bind-section">
          <h3>方式 2：从 arXiv / 直链下载</h3>
          <form className="lw-search" onSubmit={downloadRemote}>
            <input
              aria-label="PDF 下载地址"
              placeholder="输入 arXiv 链接或 .pdf 直链"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
            />
            <button type="submit" disabled={!!busy || !urlInput.trim()}>
              {busy === 'download' ? '下载中…' : '下载并绑定'}
            </button>
          </form>
        </section>

        <section className="pdf-bind-section">
          <h3>方式 3：关联文献库已有 PDF（不移动原文件）</h3>
          <input
            aria-label="筛选库中 PDF"
            className="pdf-bind-search"
            placeholder="按文件名、目录或 arXiv ID 筛选…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {loading && <p className="lw-loading">正在扫描本地 PDF…</p>}
          <div className="pdf-candidate-list">
            {(candidates?.items || []).map((item) => (
              <div key={item.path} className="pdf-candidate-row">
                <div className="pdf-candidate-info">
                  <strong>{item.name}</strong>
                  <small>{item.dir}</small>
                </div>
                <button
                  type="button"
                  disabled={!!busy || item.bound}
                  onClick={() => bindLocal(item.path)}
                >
                  {item.bound ? '已绑定' : busy === 'bind:' + item.path ? '绑定中…' : '绑定'}
                </button>
              </div>
            ))}
            {candidates && !candidates.items.length && <p className="lw-empty">未找到匹配的本地 PDF。</p>}
          </div>
        </section>
      </div>
    </DocumentDialog>
  )
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false
  for (const v of a) if (!b.has(v)) return false
  return true
}

export function PdfReader({
  active = true,
  embedded = false,
  headerCompact = false,
  onToggleCompact = null,
  binding,
  paperId,
  src,
  pdfUrl,
  call,
  quoteMode,
  onChangeQuoteMode,
  excerpts,
  onSelectionFinished,
  onAppendQuote,
  onExplainSelection,
  onRecordInsight,
  onOpenQuotes,
  onPageChange,
  onBound,
  citation,
  onClearCitation,
}) {
  const scrollRef = useRef(null)
  const pageNodesRef = useRef(new Map())
  const visibleRatiosRef = useRef(new Map())
  const viewportSetRef = useRef(new Set([1]))
  const prefetchSetRef = useRef(new Set([1, 2]))
  const viewportObsRef = useRef(null)
  const prefetchObsRef = useRef(null)
  const activeRef = useRef(active)
  const currentPageRef = useRef(1)
  const savedScrollTopRef = useRef(0)
  const widthInitializedRef = useRef(false)
  const widthDebounceRef = useRef(null)
  const zoomDebounceRef = useRef(null)
  const forcedTimerRef = useRef(null)
  const pendingCiteJumpRef = useRef(false)
  const pendingZoomAnchorRef = useRef(null)
  const lastScrollHeightRef = useRef(0)
  const lastCiteNonceRef = useRef(null)
  const numPagesRef = useRef(0)
  const zoomStateRef = useRef({
    zoomMode: 'fit-width',
    zoomScale: 1,
    containerWidth: 720,
    defaultBaseWidth: 612 * BASE_SCALE,
    pageMap: new Map(),
  })
  const latestPropsRef = useRef({ onSelectionFinished, onPageChange, pdfIndex: null })

  const [doc, setDoc] = useState(null)
  const [scheduler, setScheduler] = useState(null)
  const [numPages, setNumPages] = useState(0)
  const [loadError, setLoadError] = useState('')
  const [loading, setLoading] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [pdfIndex, setPdfIndex] = useState(null)
  const [measuredFirstPage, setMeasuredFirstPage] = useState(null)

  const [currentPage, setCurrentPage] = useState(1)
  const [pageInput, setPageInput] = useState('1')
  const [zoomMode, setZoomMode] = useState('fit-width') // 'fit-width' | 'fixed'
  const [zoomScale, setZoomScale] = useState(1)
  const [renderZoomScale, setRenderZoomScale] = useState(1)
  const [containerWidth, setContainerWidth] = useState(720)
  const [renderContainerWidth, setRenderContainerWidth] = useState(720)
  const [viewportPages, setViewportPages] = useState(() => new Set([1]))
  const [prefetchPages, setPrefetchPages] = useState(() => new Set([1, 2]))
  const [bindOpen, setBindOpen] = useState(false)

  // In-PDF search state
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')
  const [searchHits, setSearchHits] = useState([]) // [{ page, b, bbox, text }]
  const [searchCursor, setSearchCursor] = useState(0)
  const searchInputRef = useRef(null)
  const searchImeRef = useRef(null)
  if (!searchImeRef.current) searchImeRef.current = createImeCompositionTracker()
  const searchIme = searchImeRef.current

  // Active citation state
  const [activeCite, setActiveCite] = useState(null)
  const [citeStatus, setCiteStatus] = useState('')
  const [forcedPage, setForcedPage] = useState(null)

  // Floating selection bubble state
  const [bubble, setBubble] = useState(null)

  activeRef.current = active
  currentPageRef.current = currentPage
  latestPropsRef.current = { onSelectionFinished, onPageChange, pdfIndex }

  // Cleanup debounce timers on unmount
  useEffect(() => {
    return () => {
      clearTimeout(widthDebounceRef.current)
      clearTimeout(zoomDebounceRef.current)
      clearTimeout(forcedTimerRef.current)
    }
  }, [])

  // Preserve scroll position & dismiss floating bubble across tab keep-alive toggles
  useLayoutEffect(() => {
    if (!active) {
      setBubble(null)
      return
    }
    const el = scrollRef.current
    if (!el) return
    const w = el.clientWidth
    const h = el.clientHeight
    if (w > 0) {
      if (h > 0) lastScrollHeightRef.current = h
      zoomStateRef.current = { ...zoomStateRef.current, containerWidth: w }
      setContainerWidth(w)
      setRenderContainerWidth(w)
      widthInitializedRef.current = true
    }
    if (!pendingCiteJumpRef.current && savedScrollTopRef.current > 0) {
      el.scrollTop = savedScrollTopRef.current
    }
    pendingCiteJumpRef.current = false
  }, [active])

  // Load PDF document via shared legacy pdfjs-dist Worker
  useEffect(() => {
    if (!src?.pdf || !pdfUrl) {
      setDoc(null)
      setScheduler(null)
      setNumPages(0)
      setLoadError('')
      setLoading(false)
      return
    }
    const ac = new AbortController()
    let handle = null
    let nextScheduler = null
    setLoading(true)
    setLoadError('')
    setDoc(null)
    setScheduler(null)
    setNumPages(0)
    setMeasuredFirstPage(null)
    setCurrentPage(1)
    setPageInput('1')
    savedScrollTopRef.current = 0
    pendingZoomAnchorRef.current = null
    visibleRatiosRef.current.clear()
    openPdfDocument(pdfUrl, binding, ac.signal)
      .then((opened) => {
        if (ac.signal.aborted) {
          void opened.dispose()
          return
        }
        handle = opened
        nextScheduler = createPdfRenderScheduler({
          maxConcurrent: 1,
          maxRetained: 10,
          keepRadius: 4,
        })
        const seedViewport = new Set([1])
        const seedPrefetch = new Set(opened.doc.numPages >= 2 ? [1, 2] : [1])
        viewportSetRef.current = seedViewport
        prefetchSetRef.current = seedPrefetch
        setViewportPages(new Set(seedViewport))
        setPrefetchPages(new Set(seedPrefetch))
        setScheduler(nextScheduler)
        setDoc(opened.doc)
        setNumPages(opened.doc.numPages)
        setLoading(false)
      })
      .catch((err) => {
        if (ac.signal.aborted) return
        setLoadError(err?.message || 'PDF 加载失败')
        setLoading(false)
      })
    return () => {
      ac.abort()
      nextScheduler?.dispose()
      void handle?.dispose?.()
    }
  }, [src?.pdf, src?.pdfPath, pdfUrl, binding, reloadNonce])

  // Load PyMuPDF BBox index in parallel (never blocks PDF rendering)
  useEffect(() => {
    if (!src?.pdf) {
      setPdfIndex(null)
      return
    }
    let alive = true
    call('pdfIndex')
      .then((res) => {
        if (alive && res?.pages) setPdfIndex(res)
      })
      .catch(() => {
        if (alive) setPdfIndex(null)
      })
    return () => {
      alive = false
    }
  }, [call, src?.pdf, src?.pdfPath, reloadNonce])

  const pageMap = useMemo(() => {
    const map = new Map()
    for (const entry of pdfIndex?.pages || []) map.set(entry.page, entry)
    return map
  }, [pdfIndex])

  const defaultPageSize = useMemo(() => {
    const first = pdfIndex?.pages?.[0]
    if (first?.width > 0 && first?.height > 0) {
      return { width: first.width * BASE_SCALE, height: first.height * BASE_SCALE }
    }
    if (measuredFirstPage) return measuredFirstPage
    return { width: 612 * BASE_SCALE, height: 792 * BASE_SCALE }
  }, [pdfIndex, measuredFirstPage])

  numPagesRef.current = numPages
  zoomStateRef.current = {
    zoomMode,
    zoomScale,
    containerWidth,
    defaultBaseWidth: defaultPageSize.width,
    pageMap,
  }

  const capturePendingAnchor = useCallback((pointerClientX, pointerClientY, sampleOriginY) => {
    if (!activeRef.current || pendingZoomAnchorRef.current) return null
    const anchor = captureScrollAnchor({
      scrollEl: scrollRef.current,
      pageNodes: pageNodesRef.current,
      numPages: numPagesRef.current,
      pointerClientX,
      pointerClientY,
      sampleOriginY,
    })
    if (anchor) pendingZoomAnchorRef.current = anchor
    return anchor
  }, [])

  const getBaseWidthForPage = useCallback((pageNumber) => {
    const zs = zoomStateRef.current
    const meta = zs.pageMap.get(pageNumber)
    return meta?.width > 0 ? meta.width * BASE_SCALE : zs.defaultBaseWidth
  }, [])

  // Restore exact reading anchor synchronously before paint whenever zoom or fit-width layout changes.
  useLayoutEffect(() => {
    const anchor = pendingZoomAnchorRef.current
    if (!anchor) return
    pendingZoomAnchorRef.current = null
    if (!activeRef.current) return
    const scrollEl = scrollRef.current
    const pageEl = pageNodesRef.current.get(anchor.pageNumber)
    if (!scrollEl || !pageEl) return
    const nextPos = computeRestoredScrollPosition({
      anchor,
      scrollRect: scrollEl.getBoundingClientRect(),
      clientLeft: scrollEl.clientLeft,
      clientTop: scrollEl.clientTop,
      clientWidth: scrollEl.clientWidth,
      clientHeight: scrollEl.clientHeight,
      scrollWidth: scrollEl.scrollWidth,
      scrollHeight: scrollEl.scrollHeight,
      scrollLeft: scrollEl.scrollLeft,
      scrollTop: scrollEl.scrollTop,
      pageRect: pageEl.getBoundingClientRect(),
    })
    if (!nextPos) return
    scrollEl.scrollLeft = nextPos.scrollLeft
    scrollEl.scrollTop = nextPos.scrollTop
    savedScrollTopRef.current = scrollEl.scrollTop
  }, [zoomMode, zoomScale, containerWidth])

  // Track scroll container width with immediate CSS scaling + debounced high-DPI re-render
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = () => {
      if (!activeRef.current) return
      const w = el.clientWidth
      const h = el.clientHeight
      if (w <= 0) return
      if (!widthInitializedRef.current) {
        widthInitializedRef.current = true
        lastScrollHeightRef.current = h
        zoomStateRef.current = { ...zoomStateRef.current, containerWidth: w }
        setContainerWidth(w)
        setRenderContainerWidth(w)
        return
      }
      const prevH = lastScrollHeightRef.current
      lastScrollHeightRef.current = h
      if (w !== zoomStateRef.current.containerWidth) {
        if (zoomStateRef.current.zoomMode === 'fit-width') {
          capturePendingAnchor(undefined, undefined, prevH > 0 ? prevH / 2 : undefined)
        }
        zoomStateRef.current = { ...zoomStateRef.current, containerWidth: w }
        setContainerWidth(w)
      }
      clearTimeout(widthDebounceRef.current)
      widthDebounceRef.current = setTimeout(() => {
        setRenderContainerWidth(w)
      }, INTERACTION_SETTLE_MS)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => {
      ro.disconnect()
      clearTimeout(widthDebounceRef.current)
    }
  }, [src?.pdf, capturePendingAnchor])

  // Two shared IntersectionObservers scoped to `.pdf-scroll` instead of 2*N per-page observers
  useEffect(() => {
    const scrollEl = scrollRef.current
    if (!scrollEl || !doc || numPages <= 0) return
    if (typeof IntersectionObserver === 'undefined') {
      const fallback = new Set(Array.from({ length: Math.min(numPages, 4) }, (_, i) => i + 1))
      viewportSetRef.current = fallback
      prefetchSetRef.current = fallback
      setViewportPages(new Set(fallback))
      setPrefetchPages(new Set(fallback))
      return
    }

    const viewportObserver = new IntersectionObserver(
      (entries) => {
        if (!activeRef.current) return
        const nextSet = new Set(viewportSetRef.current)
        for (const e of entries) {
          const pNum = Number(e.target.getAttribute('data-pdf-page'))
          if (!pNum) continue
          if (e.isIntersecting) {
            nextSet.add(pNum)
            visibleRatiosRef.current.set(pNum, e.intersectionRatio)
          } else {
            nextSet.delete(pNum)
            visibleRatiosRef.current.delete(pNum)
          }
        }
        if (!setsEqual(nextSet, viewportSetRef.current)) {
          viewportSetRef.current = nextSet
          setViewportPages(nextSet)
        }
        if (visibleRatiosRef.current.size > 0) {
          let bestPage = currentPageRef.current
          let bestRatio = -1
          for (const [p, r] of visibleRatiosRef.current.entries()) {
            if (r > bestRatio) {
              bestRatio = r
              bestPage = p
            }
          }
          scheduler?.setCenter(bestPage)
          setCurrentPage((prev) => {
            if (prev === bestPage) return prev
            setPageInput(String(bestPage))
            latestPropsRef.current.onPageChange?.(bestPage)
            return bestPage
          })
        }
      },
      { root: scrollEl, rootMargin: '0px', threshold: [0, 0.15, 0.5, 0.85] },
    )

    const prefetchObserver = new IntersectionObserver(
      (entries) => {
        if (!activeRef.current) return
        const nextSet = new Set(prefetchSetRef.current)
        for (const e of entries) {
          const pNum = Number(e.target.getAttribute('data-pdf-page'))
          if (!pNum) continue
          if (e.isIntersecting) nextSet.add(pNum)
          else nextSet.delete(pNum)
        }
        if (!setsEqual(nextSet, prefetchSetRef.current)) {
          prefetchSetRef.current = nextSet
          setPrefetchPages(nextSet)
        }
      },
      { root: scrollEl, rootMargin: '35% 0px', threshold: 0 },
    )

    viewportObsRef.current = viewportObserver
    prefetchObsRef.current = prefetchObserver
    for (const node of pageNodesRef.current.values()) {
      viewportObserver.observe(node)
      prefetchObserver.observe(node)
    }
    return () => {
      viewportObserver.disconnect()
      prefetchObserver.disconnect()
      if (viewportObsRef.current === viewportObserver) viewportObsRef.current = null
      if (prefetchObsRef.current === prefetchObserver) prefetchObsRef.current = null
    }
  }, [doc, numPages, scheduler])


  const handleMeasureFirstPage = useCallback((width, height) => {
    if (!(width > 0 && height > 0)) return
    setMeasuredFirstPage((prev) =>
      prev && Math.abs(prev.width - width) < 1 && Math.abs(prev.height - height) < 1 ? prev : { width, height },
    )
  }, [])

  const registerNode = useCallback((pageNum, el) => {
    const prev = pageNodesRef.current.get(pageNum)
    if (prev && prev !== el) {
      viewportObsRef.current?.unobserve(prev)
      prefetchObsRef.current?.unobserve(prev)
    }
    if (el) {
      pageNodesRef.current.set(pageNum, el)
      viewportObsRef.current?.observe(el)
      prefetchObsRef.current?.observe(el)
    } else {
      pageNodesRef.current.delete(pageNum)
    }
  }, [])

  const searchRectsByPage = useMemo(() => {
    const map = new Map()
    for (const h of searchHits) {
      let arr = map.get(h.page)
      if (!arr) {
        arr = []
        map.set(h.page, arr)
      }
      arr.push(h.bbox)
    }
    return map
  }, [searchHits])

  const activeCiteInfo = useMemo(() => {
    if (!activeCite?.page) return { page: 0, rects: EMPTY_RECTS, mode: 'none' }
    const entry = pageMap.get(activeCite.page)
    const info = getPageRectsForCitation(entry, activeCite)
    return {
      page: activeCite.page,
      rects: info.rects.length ? info.rects : EMPTY_RECTS,
      mode: info.mode,
    }
  }, [activeCite, pageMap])

  const scrollToPage = useCallback(
    (targetPage, yFraction = 0) => {
      const clamped = Math.max(1, Math.min(numPages || 9999, Math.floor(targetPage)))
      pendingZoomAnchorRef.current = null
      setForcedPage(clamped)
      clearTimeout(forcedTimerRef.current)
      forcedTimerRef.current = setTimeout(() => {
        setForcedPage((prev) => (prev === clamped ? null : prev))
      }, 1500)
      scheduler?.setCenter(clamped)
      setCurrentPage(clamped)
      setPageInput(String(clamped))
      latestPropsRef.current.onPageChange?.(clamped)
      requestAnimationFrame(() => {
        const scrollEl = scrollRef.current
        const pageEl = pageNodesRef.current.get(clamped)
        if (!scrollEl || !pageEl) return
        const top = Math.max(0, pageEl.offsetTop + Math.max(0, yFraction * pageEl.offsetHeight - 84) - 12)
        savedScrollTopRef.current = top
        scrollEl.scrollTo({ top, behavior: 'smooth' })
      })
    },
    [numPages, scheduler],
  )

  // Handle incoming citation jump from Agent Chat or Excerpt click
  useEffect(() => {
    if (!citation || !citation.page || !active) return
    const citeKey = citation.nonce ?? `${citation.page}:${citation.quote || ''}:${(citation.blocks || []).join(',')}`
    if (lastCiteNonceRef.current === citeKey && activeCite?.page === citation.page) return
    lastCiteNonceRef.current = citeKey
    pendingCiteJumpRef.current = true

    const targetPage = Math.max(1, Math.min(numPages || citation.page, citation.page))
    setActiveCite({ ...citation, page: targetPage })
    const entry = pageMap.get(targetPage)
    const { rects, matchedBlocks, mode } = getPageRectsForCitation(entry, citation)
    const yFrac = rects.length ? Math.min(...rects.map((r) => r[1])) : 0
    scrollToPage(targetPage, yFrac)

    if (mode === 'bbox') {
      setCiteStatus(`已精确定位：第 ${targetPage} 页 · 块 #${matchedBlocks.map((m) => m.b).join(',')}`)
    } else if (mode === 'fuzzy-block') {
      setCiteStatus(`已匹配段落：第 ${targetPage} 页 · 块 #${matchedBlocks.map((m) => m.b).join(',')}`)
    } else if (citation.quote) {
      setCiteStatus(`已定位：第 ${targetPage} 页（文本层匹配中）`)
    } else {
      setCiteStatus(`已定位：第 ${targetPage} 页`)
    }
  }, [citation, numPages, pageMap, scrollToPage, active, activeCite?.page])

  // Ctrl/Cmd + Wheel zoom inside PDF viewport (immediate CSS scale + debounced rasterize)
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onWheel = (e) => {
      if (!activeRef.current || (!e.ctrlKey && !e.metaKey)) return
      e.preventDefault()
      if (!e.deltaY) return
      const zs = zoomStateRef.current
      const existingAnchor = pendingZoomAnchorRef.current
      const anchor = existingAnchor || capturePendingAnchor(e.clientX, e.clientY)
      const anchorPage = anchor?.pageNumber || currentPageRef.current
      const effective = computeEffectiveZoomScale({
        zoomMode: zs.zoomMode,
        zoomScale: zs.zoomScale,
        containerWidth: zs.containerWidth,
        baseWidth: getBaseWidthForPage(anchorPage),
      })
      const next = computeWheelZoomScale(effective, e.deltaY)
      if (zs.zoomMode === 'fixed' && next === zs.zoomScale) {
        if (!existingAnchor) pendingZoomAnchorRef.current = null
        return
      }
      zoomStateRef.current = { ...zs, zoomMode: 'fixed', zoomScale: next }
      setZoomMode('fixed')
      setZoomScale(next)
      clearTimeout(zoomDebounceRef.current)
      zoomDebounceRef.current = setTimeout(() => {
        setRenderZoomScale(next)
      }, INTERACTION_SETTLE_MS)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
      clearTimeout(zoomDebounceRef.current)
    }
  }, [src?.pdf, capturePendingAnchor, getBaseWidthForPage])

  // Cmd/Ctrl+F opens in-PDF search while focus is in active PDF pane
  useEffect(() => {
    if (!active) return
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setBubble(null)
        if (searchOpen) setSearchOpen(false)
        else if (activeCite) {
          setActiveCite(null)
          setCiteStatus('')
          onClearCitation?.()
        }
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === 'f' &&
        scrollRef.current?.closest('.pdf-workspace')?.contains(document.activeElement)
      ) {
        e.preventDefault()
        setSearchOpen(true)
        requestAnimationFrame(() => searchInputRef.current?.focus())
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [active, searchOpen, activeCite, onClearCitation])

  // In-PDF search across PyMuPDF blocks
  useEffect(() => {
    const q = searchTerm.trim().toLowerCase()
    if (!q || !pdfIndex?.pages?.length) {
      setSearchHits([])
      setSearchCursor(0)
      return
    }
    const hits = []
    for (const p of pdfIndex.pages) {
      for (const b of p.blocks || []) {
        if (b.text.toLowerCase().includes(q)) {
          hits.push({ page: p.page, b: b.b, bbox: b.bbox, text: b.text })
        }
      }
    }
    setSearchHits(hits)
    setSearchCursor(0)
    if (hits.length) scrollToPage(hits[0].page, hits[0].bbox[1])
  }, [searchTerm, pdfIndex, scrollToPage])

  // Selection detection, passive scroll tracking & floating quote bubble
  useEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    let pointerId = null

    const finishSelection = (event) => {
      if (!activeRef.current) return
      const targetEl = event.target instanceof Element ? event.target : null
      if (targetEl?.closest('.pdf-quote-bubble, .pdf-toolbar, .pdf-searchbar')) return
      const sel = window.getSelection()
      if (
        !sel ||
        sel.isCollapsed ||
        !scroller.contains(sel.anchorNode) ||
        !scroller.contains(sel.focusNode)
      ) {
        setBubble(null)
        return
      }
      const normalized = normalizePdfSelection(sel.toString())
      if (!normalized) {
        setBubble(null)
        return
      }
      const anchorEl =
        sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement
      const pageHost = anchorEl?.closest?.('[data-pdf-page]')
      const pageNum = Number(pageHost?.getAttribute('data-pdf-page')) || currentPageRef.current || 1
      const pageEntry = latestPropsRef.current.pdfIndex?.pages?.find((p) => p.page === pageNum)
      const block = findBestBlockForSelection(pageEntry?.blocks || [], normalized)

      latestPropsRef.current.onSelectionFinished?.({
        text: normalized,
        page: pageNum,
        block,
      })

      if (normalized.length > EXCERPT_LIMIT) {
        setBubble(null)
        return
      }

      const range = sel.getRangeAt(0)
      const rect = range.getBoundingClientRect()
      const frame = scroller.parentElement.getBoundingClientRect()
      if (!rect || (!rect.width && !rect.height)) {
        setBubble(null)
        return
      }
      const hasSpaceAbove = rect.top - frame.top > 48
      const above = hasSpaceAbove
      const centerX = event.type === 'pointerup' ? event.clientX : (rect.left + rect.right) / 2
      setBubble({
        text: normalized,
        page: pageNum,
        block,
        above,
        left: Math.max(8, Math.min(frame.width - 246, centerX - frame.left - 110)),
        top: (above ? rect.top - 8 : rect.bottom + 8) - frame.top,
      })
    }

    const onPointerDown = (e) => {
      if (!activeRef.current) return
      if (e.target instanceof Element && e.target.closest('.pdf-quote-bubble')) return
      if (e.isPrimary && e.button === 0) pointerId = e.pointerId
    }
    const onPointerUp = (e) => {
      if (e.pointerId !== pointerId) return
      pointerId = null
      finishSelection(e)
    }
    const onDismiss = (e) => {
      if (!(e.target instanceof Element) || !e.target.closest('.pdf-quote-bubble')) setBubble(null)
    }
    const onScroll = () => {
      if (activeRef.current) savedScrollTopRef.current = scroller.scrollTop
      setBubble(null)
    }
    const hideBubble = () => setBubble(null)

    scroller.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('pointerup', onPointerUp, true)
    document.addEventListener('pointerdown', onDismiss, true)
    scroller.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', hideBubble)
    return () => {
      scroller.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('pointerup', onPointerUp, true)
      document.removeEventListener('pointerdown', onDismiss, true)
      scroller.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', hideBubble)
    }
  }, [src?.pdf])

  function stepZoom(dir) {
    clearTimeout(zoomDebounceRef.current)
    const zs = zoomStateRef.current
    const existingAnchor = pendingZoomAnchorRef.current
    const anchor = existingAnchor || capturePendingAnchor()
    const anchorPage = anchor?.pageNumber || currentPageRef.current
    const effective = computeEffectiveZoomScale({
      zoomMode: zs.zoomMode,
      zoomScale: zs.zoomScale,
      containerWidth: zs.containerWidth,
      baseWidth: getBaseWidthForPage(anchorPage),
    })
    const next = computeSteppedZoomScale(effective, dir)
    if (zs.zoomMode === 'fixed' && next === zs.zoomScale) {
      if (!existingAnchor) pendingZoomAnchorRef.current = null
      return
    }
    zoomStateRef.current = { ...zs, zoomMode: 'fixed', zoomScale: next }
    setZoomMode('fixed')
    setZoomScale(next)
    setRenderZoomScale(next)
  }

  function toggleZoomMode() {
    clearTimeout(zoomDebounceRef.current)
    const zs = zoomStateRef.current
    capturePendingAnchor()
    if (zs.zoomMode === 'fit-width') {
      zoomStateRef.current = { ...zs, zoomMode: 'fixed', zoomScale: 1 }
      setZoomMode('fixed')
      setZoomScale(1)
      setRenderZoomScale(1)
    } else {
      const w = scrollRef.current?.clientWidth || zs.containerWidth
      zoomStateRef.current = { ...zs, zoomMode: 'fit-width', containerWidth: w }
      setZoomMode('fit-width')
      setContainerWidth(w)
      setRenderContainerWidth(w)
    }
  }

  function jumpSearch(delta) {
    if (!searchHits.length) return
    const next = (searchCursor + delta + searchHits.length) % searchHits.length
    setSearchCursor(next)
    scrollToPage(searchHits[next].page, searchHits[next].bbox[1])
  }

  const bubbleAlreadyPinned =
    bubble && excerpts.some((item) => item.text === bubble.text && (!item.page || item.page === bubble.page))

  // Empty state when paper has no bound PDF yet
  if (!src?.pdf) {
    if (!active) return null
    return (
      <div className="pdf-empty-wrap">
        <div className="pdf-empty-card">
          <h3>该论文暂未绑定本地 PDF</h3>
          <p>绑定 PDF 后即可使用「左 PDF + 右 Chat」分栏阅读、划词追问和点击引用定位高亮。</p>
          <div className="pdf-empty-actions">
            <button type="button" className="lw-primary" onClick={() => setBindOpen(true)}>
              绑定 / 上传 / 下载 PDF
            </button>
            {src?.url && (
              <a className="pdf-ext-link" href={src.url} target="_blank" rel="noreferrer">
                打开原文网页 ↗
              </a>
            )}
          </div>
        </div>
        <PdfBindDialog
          open={bindOpen}
          close={() => setBindOpen(false)}
          call={call}
          binding={binding}
          paperId={paperId}
          src={src}
          onBound={onBound}
        />
      </div>
    )
  }

  return (
    <div className={'pdf-workspace' + (active ? '' : ' pdf-workspace-hidden')} hidden={!active} tabIndex={-1}>
      <div className={'pdf-toolbar' + (embedded ? ' is-embedded' : '')} role="toolbar" aria-label="PDF 阅读工具栏">
        {embedded && headerCompact && onToggleCompact && (
          <div className="pdf-tool-group">
            <button
              type="button"
              className="pdf-restore-tabs-btn"
              title="展开论文子标签栏"
              onClick={onToggleCompact}
            >
              标签栏
            </button>
          </div>
        )}
        <div className="pdf-tool-group">
          <button
            type="button"
            aria-label="上一页"
            title="上一页"
            disabled={currentPage <= 1}
            onClick={() => scrollToPage(currentPage - 1)}
          >
            ‹
          </button>
          <form
            className="pdf-page-jump"
            onSubmit={(e) => {
              e.preventDefault()
              const n = Number(pageInput)
              if (n >= 1 && n <= numPages) scrollToPage(n)
              else setPageInput(String(currentPage))
            }}
          >
            <input
              aria-label="页码"
              value={pageInput}
              onChange={(e) => setPageInput(e.target.value)}
              onBlur={() => setPageInput(String(currentPage))}
            />
            <span>/ {numPages || '…'}</span>
          </form>
          <button
            type="button"
            aria-label="下一页"
            title="下一页"
            disabled={!numPages || currentPage >= numPages}
            onClick={() => scrollToPage(currentPage + 1)}
          >
            ›
          </button>
        </div>

        <div className="pdf-tool-group">
          <button type="button" aria-label="缩小" title="缩小" onClick={() => stepZoom(-1)}>
            −
          </button>
          <button
            type="button"
            className="pdf-zoom-readout"
            title={
              zoomMode === 'fit-width'
                ? `切换适应宽度 / 100%（当前 ${Math.round(
                    computeEffectiveZoomScale({
                      zoomMode,
                      zoomScale,
                      containerWidth,
                      baseWidth: getBaseWidthForPage(currentPage),
                    }) * 100,
                  )}%）`
                : '切换适应宽度 / 100%'
            }
            onClick={toggleZoomMode}
          >
            {zoomMode === 'fit-width' ? '适宽' : Math.round(zoomScale * 100) + '%'}
          </button>
          <button type="button" aria-label="放大" title="放大" onClick={() => stepZoom(1)}>
            +
          </button>
        </div>

        <div className="pdf-tool-group">
          <button
            type="button"
            aria-pressed={searchOpen}
            title="在 PDF 中搜索（⌘F）"
            onClick={() => {
              setSearchOpen((v) => !v)
              if (!searchOpen) requestAnimationFrame(() => searchInputRef.current?.focus())
            }}
          >
            搜索
          </button>
          {!embedded && (
            <select
              aria-label="PDF 划词引用模式"
              title="划词引用模式：自动跟随（1 段）或手动追加"
              value={quoteMode}
              onChange={(e) => onChangeQuoteMode(e.target.value)}
            >
              <option value="auto">划词: 跟随</option>
              <option value="manual">划词: 手动</option>
            </select>
          )}
          {excerpts.length > 0 && (
            <button type="button" className="pdf-quote-pill" onClick={onOpenQuotes}>
              引用 {excerpts.length}
            </button>
          )}
        </div>

        <div className="pdf-tool-group pdf-tool-right">
          <button type="button" title={src.pdfPath || '更换绑定 PDF'} onClick={() => setBindOpen(true)}>
            更换 PDF
          </button>
          <a className="pdf-tool-link" href={pdfUrl} target="_blank" rel="noreferrer" title="在新标签页打开原始 PDF">
            原件 ↗
          </a>
        </div>
      </div>

      {searchOpen && (
        <div className="pdf-searchbar">
          <input
            ref={searchInputRef}
            aria-label="在 PDF 中搜索文本"
            placeholder={pdfIndex?.pages?.length ? '输入关键词检索整篇 PDF…' : '正在准备 PDF 文本索引…'}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            onCompositionStart={searchIme.onCompositionStart}
            onCompositionUpdate={searchIme.onCompositionUpdate}
            onCompositionEnd={searchIme.onCompositionEnd}
            onBlur={searchIme.reset}
            onKeyDown={(e) => {
              if (searchIme.shouldIgnoreKeyDown(e)) return
              if (e.key === 'Enter') {
                e.preventDefault()
                jumpSearch(e.shiftKey ? -1 : 1)
              }
            }}
          />
          {searchTerm.trim() && (
            <small className="pdf-search-count">
              {searchHits.length ? `${searchCursor + 1} / ${searchHits.length}` : '无匹配'}
            </small>
          )}
          <button type="button" disabled={!searchHits.length} onClick={() => jumpSearch(-1)}>
            上一个
          </button>
          <button type="button" disabled={!searchHits.length} onClick={() => jumpSearch(1)}>
            下一个
          </button>
          <button
            type="button"
            aria-label="关闭 PDF 搜索"
            onClick={() => {
              setSearchOpen(false)
              setSearchTerm('')
            }}
          >
            ×
          </button>
        </div>
      )}

      <div ref={scrollRef} className="pdf-scroll" data-pdf-viewer>
        {loading && (
          <div className="pdf-state">
            <p className="lw-loading" role="status">
              正在渲染 PDF…
            </p>
          </div>
        )}
        {loadError && (
          <div className="pdf-state">
            <p className="lw-error" role="alert">
              {loadError}{' '}
              <button type="button" onClick={() => setReloadNonce((n) => n + 1)}>
                重试
              </button>{' '}
              <button type="button" onClick={() => setBindOpen(true)}>
                重新绑定 PDF
              </button>
            </p>
          </div>
        )}
        {doc && scheduler && numPages > 0 && (
          <div className="pdf-pages">
            {Array.from({ length: numPages }, (_, idx) => {
              const pNum = idx + 1
              const meta = pageMap.get(pNum)
              const isCitePage = activeCiteInfo.page === pNum
              const highlightRects = isCitePage ? activeCiteInfo.rects : EMPTY_RECTS
              const pageSearchRects = searchRectsByPage.get(pNum) || EMPTY_RECTS
              const isForced = forcedPage === pNum || isCitePage
              const isAdjacent = Math.abs(pNum - currentPage) === 1
              const renderTier = isForced
                ? 0
                : viewportPages.has(pNum)
                  ? 1
                  : prefetchPages.has(pNum) || isAdjacent
                    ? 2
                    : -1
              return (
                <PdfPage
                  key={pNum}
                  doc={doc}
                  scheduler={scheduler}
                  pageNumber={pNum}
                  pageMeta={meta}
                  defaultPageSize={defaultPageSize}
                  zoomMode={zoomMode}
                  zoomScale={zoomScale}
                  renderZoomScale={renderZoomScale}
                  containerWidth={containerWidth}
                  renderContainerWidth={renderContainerWidth}
                  renderTier={renderTier}
                  highlightRects={highlightRects}
                  highlightQuote={isCitePage ? activeCite.quote : ''}
                  searchRects={pageSearchRects}
                  pageFlash={isCitePage && !highlightRects.length}
                  onMeasureFirstPage={pNum === 1 ? handleMeasureFirstPage : undefined}
                  registerNode={registerNode}
                />
              )
            })}
          </div>
        )}
      </div>

      {citeStatus && (
        <div className="pdf-cite-toast" role="status">
          <span>{citeStatus}</span>
          <button
            type="button"
            aria-label="清除引用高亮"
            onClick={() => {
              setActiveCite(null)
              setCiteStatus('')
              onClearCitation?.()
            }}
          >
            ×
          </button>
        </div>
      )}

      {bubble && (
        <div
          className="pdf-quote-bubble"
          data-above={bubble.above}
          style={{ left: bubble.left, top: bubble.top }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <button
            type="button"
            disabled={bubbleAlreadyPinned}
            onClick={() => {
              onAppendQuote?.({ text: bubble.text, page: bubble.page, block: bubble.block })
              setBubble(null)
            }}
          >
            {bubbleAlreadyPinned ? '已引用' : '追加到 Chat'}
          </button>
          <button
            type="button"
            className="pdf-bubble-primary"
            onClick={() => {
              onExplainSelection?.({ text: bubble.text, page: bubble.page, block: bubble.block })
              setBubble(null)
            }}
          >
            解释这段
          </button>
          <button
            type="button"
            onClick={() => {
              onRecordInsight?.({ text: bubble.text, page: bubble.page, block: bubble.block })
              setBubble(null)
            }}
          >
            记洞察
          </button>
        </div>
      )}

      <PdfBindDialog
        open={bindOpen}
        close={() => setBindOpen(false)}
        call={call}
        binding={binding}
        paperId={paperId}
        src={src}
        onBound={onBound}
      />
    </div>
  )
}

function buildPdfItemMatchRect(item, startChar, matchLen, viewport) {
  const tx = item?.transform
  const itemText = typeof item?.str === 'string' ? item.str : ''
  if (!Array.isArray(tx) || tx.length < 6 || !viewport?.width || !viewport?.height) return null
  const fontH = Math.hypot(tx[2], tx[3]) || Math.abs(item.height || 10)
  const itemW = Math.max(0, Number(item.width) || 0)
  const totalLen = Math.max(1, itemText.length)
  const xStartFrac = itemW > 0 ? Math.max(0, Math.min(1, startChar / totalLen)) : 0
  const xEndFrac = itemW > 0 ? Math.max(xStartFrac, Math.min(1, (startChar + matchLen) / totalLen)) : 1
  const dirLen = Math.hypot(tx[0], tx[1]) || 1
  const ux = tx[0] / dirLen
  const uy = tx[1] / dirLen
  const x1 = tx[4] + ux * itemW * xStartFrac
  const y1 = tx[5] + uy * itemW * xStartFrac
  const x2 = tx[4] + ux * itemW * xEndFrac
  const y2 = tx[5] + uy * itemW * xEndFrac + fontH
  const rect = viewport.convertToViewportRectangle([x1, y1, x2, y2])
  const minX = Math.max(0, Math.min(rect[0], rect[2]) / viewport.width)
  const maxX = Math.min(1, Math.max(rect[0], rect[2]) / viewport.width)
  const minY = Math.max(0, Math.min(rect[1], rect[3]) / viewport.height)
  const maxY = Math.min(1, Math.max(rect[1], rect[3]) / viewport.height)
  if (!(maxX > minX && maxY > minY)) return null
  return [minX, minY, maxX, maxY]
}

const MAX_WORKSPACE_PDF_SEARCH_HITS = 500
const WORKSPACE_PDFJS_BINDING = 'siling-uaw-pdf'

/**
 * Reusable standalone PDF previewer for the Agent Workspace File Explorer.
 * Reuses the legacy pdfjs-dist shared worker, viewport IntersectionObserver scheduler,
 * TextLayer selection, and anchored zoom math without requiring a Library paper binding.
 */
export function WorkspacePdfPreview({
  pdfUrl = '',
  name = '',
  findTrigger = null,
  onMetaChange = null,
  onOpenExternal = null,
}) {
  const rootRef = useRef(null)
  const scrollRef = useRef(null)
  const pageNodesRef = useRef(new Map())
  const visibleRatiosRef = useRef(new Map())
  const viewportSetRef = useRef(new Set([1]))
  const prefetchSetRef = useRef(new Set([1, 2]))
  const viewportObsRef = useRef(null)
  const prefetchObsRef = useRef(null)
  const pageTextCacheRef = useRef(new Map())
  const searchRunRef = useRef(0)
  const searchInputRef = useRef(null)
  const searchImeRef = useRef(null)
  if (!searchImeRef.current) searchImeRef.current = createImeCompositionTracker()
  const searchIme = searchImeRef.current
  const pageImeRef = useRef(null)
  if (!pageImeRef.current) pageImeRef.current = createImeCompositionTracker()
  const pageIme = pageImeRef.current

  const widthInitializedRef = useRef(false)
  const widthDebounceRef = useRef(null)
  const zoomDebounceRef = useRef(null)
  const forcedTimerRef = useRef(null)
  const pendingZoomAnchorRef = useRef(null)
  const lastScrollHeightRef = useRef(0)
  const numPagesRef = useRef(0)
  const currentPageRef = useRef(1)
  const lastFindNonceRef = useRef(0)
  const onMetaChangeRef = useRef(onMetaChange)
  onMetaChangeRef.current = onMetaChange

  const zoomStateRef = useRef({
    zoomMode: 'fit-width',
    zoomScale: 1,
    containerWidth: 640,
    defaultBaseWidth: 612 * BASE_SCALE,
  })

  const [doc, setDoc] = useState(null)
  const [scheduler, setScheduler] = useState(null)
  const [numPages, setNumPages] = useState(0)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [reloadNonce, setReloadNonce] = useState(0)
  const [measuredFirstPage, setMeasuredFirstPage] = useState(null)
  const [pageSizes, setPageSizes] = useState(() => new Map())
  const [currentPage, setCurrentPage] = useState(1)
  const [pageInput, setPageInput] = useState('1')
  const [zoomMode, setZoomMode] = useState('fit-width')
  const [zoomScale, setZoomScale] = useState(1)
  const [renderZoomScale, setRenderZoomScale] = useState(1)
  const [containerWidth, setContainerWidth] = useState(640)
  const [renderContainerWidth, setRenderContainerWidth] = useState(640)
  const [viewportPages, setViewportPages] = useState(() => new Set([1]))
  const [prefetchPages, setPrefetchPages] = useState(() => new Set([1, 2]))
  const [forcedPage, setForcedPage] = useState(null)

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')
  const [searchBusy, setSearchBusy] = useState(false)
  const [searchHits, setSearchHits] = useState([])
  const [searchCursor, setSearchCursor] = useState(0)

  const defaultPageSize = useMemo(
    () => measuredFirstPage || { width: 612 * BASE_SCALE, height: 792 * BASE_SCALE },
    [measuredFirstPage],
  )

  numPagesRef.current = numPages
  currentPageRef.current = currentPage
  zoomStateRef.current = {
    zoomMode,
    zoomScale,
    containerWidth,
    defaultBaseWidth: defaultPageSize.width,
  }

  useEffect(() => {
    return () => {
      clearTimeout(widthDebounceRef.current)
      clearTimeout(zoomDebounceRef.current)
      clearTimeout(forcedTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!pdfUrl) {
      setDoc(null)
      setScheduler(null)
      setNumPages(0)
      setLoading(false)
      setLoadError('')
      return undefined
    }
    const ac = new AbortController()
    let handle = null
    let nextScheduler = null
    searchRunRef.current += 1
    pageTextCacheRef.current.clear()
    setSearchHits([])
    setSearchCursor(0)
    setSearchBusy(false)
    setLoading(true)
    setLoadError('')
    setDoc(null)
    setScheduler(null)
    setNumPages(0)
    setMeasuredFirstPage(null)
    setPageSizes(new Map())
    setCurrentPage(1)
    setPageInput('1')
    pendingZoomAnchorRef.current = null
    visibleRatiosRef.current.clear()

    openPdfDocument(pdfUrl, WORKSPACE_PDFJS_BINDING, ac.signal)
      .then((opened) => {
        if (ac.signal.aborted) {
          void opened.dispose()
          return
        }
        handle = opened
        nextScheduler = createPdfRenderScheduler({
          maxConcurrent: 1,
          maxRetained: 8,
          keepRadius: 3,
        })
        const seedViewport = new Set([1])
        const seedPrefetch = new Set(opened.doc.numPages >= 2 ? [1, 2] : [1])
        viewportSetRef.current = seedViewport
        prefetchSetRef.current = seedPrefetch
        setViewportPages(new Set(seedViewport))
        setPrefetchPages(new Set(seedPrefetch))
        setScheduler(nextScheduler)
        setDoc(opened.doc)
        setNumPages(opened.doc.numPages)
        setLoading(false)
        onMetaChangeRef.current?.({ numPages: opened.doc.numPages, currentPage: 1 })
      })
      .catch((err) => {
        if (ac.signal.aborted) return
        const isPassword = err?.name === 'PasswordException'
        setLoadError(
          isPassword
            ? '此 PDF 已加密，暂不支持内联预览，请用系统默认应用打开。'
            : err?.message || 'PDF 加载失败',
        )
        setLoading(false)
      })

    return () => {
      ac.abort()
      searchRunRef.current += 1
      nextScheduler?.dispose()
      void handle?.dispose?.()
    }
  }, [pdfUrl, reloadNonce])

  // Notify parent when active page changes
  useEffect(() => {
    if (numPages > 0) {
      onMetaChangeRef.current?.({ numPages, currentPage })
    }
  }, [numPages, currentPage])

  // External Cmd+F trigger from FileExplorerPane / UawInspector
  useEffect(() => {
    if (!findTrigger?.nonce || findTrigger.nonce === lastFindNonceRef.current) return
    lastFindNonceRef.current = findTrigger.nonce
    if (typeof findTrigger.initialQuery === 'string' && findTrigger.initialQuery) {
      setSearchTerm(findTrigger.initialQuery)
    }
    setSearchOpen(true)
    requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select?.()
    })
  }, [findTrigger])

  // Local Cmd+F & Escape handling while focus sits inside PDF viewer
  useEffect(() => {
    const onKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && String(e.key || '').toLowerCase() === 'f') {
        if (rootRef.current?.contains(document.activeElement)) {
          e.preventDefault()
          e.stopPropagation()
          setSearchOpen(true)
          requestAnimationFrame(() => {
            searchInputRef.current?.focus()
            searchInputRef.current?.select?.()
          })
        }
        return
      }
      if (e.key === 'Escape' && searchOpen && rootRef.current?.contains(document.activeElement)) {
        e.preventDefault()
        e.stopPropagation()
        setSearchOpen(false)
        setSearchTerm('')
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [searchOpen])

  const capturePendingAnchor = useCallback((pointerClientX, pointerClientY, sampleOriginY) => {
    if (pendingZoomAnchorRef.current) return null
    const anchor = captureScrollAnchor({
      scrollEl: scrollRef.current,
      pageNodes: pageNodesRef.current,
      numPages: numPagesRef.current,
      pointerClientX,
      pointerClientY,
      sampleOriginY,
    })
    if (anchor) pendingZoomAnchorRef.current = anchor
    return anchor
  }, [])

  useLayoutEffect(() => {
    const anchor = pendingZoomAnchorRef.current
    if (!anchor) return
    pendingZoomAnchorRef.current = null
    const scrollEl = scrollRef.current
    const pageEl = pageNodesRef.current.get(anchor.pageNumber)
    if (!scrollEl || !pageEl) return
    const nextPos = computeRestoredScrollPosition({
      anchor,
      scrollRect: scrollEl.getBoundingClientRect(),
      clientLeft: scrollEl.clientLeft,
      clientTop: scrollEl.clientTop,
      clientWidth: scrollEl.clientWidth,
      clientHeight: scrollEl.clientHeight,
      scrollWidth: scrollEl.scrollWidth,
      scrollHeight: scrollEl.scrollHeight,
      scrollLeft: scrollEl.scrollLeft,
      scrollTop: scrollEl.scrollTop,
      pageRect: pageEl.getBoundingClientRect(),
    })
    if (!nextPos) return
    scrollEl.scrollLeft = nextPos.scrollLeft
    scrollEl.scrollTop = nextPos.scrollTop
  }, [zoomMode, zoomScale, containerWidth])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return undefined
    const update = () => {
      const w = el.clientWidth
      const h = el.clientHeight
      if (w <= 0) return
      if (!widthInitializedRef.current) {
        widthInitializedRef.current = true
        lastScrollHeightRef.current = h
        zoomStateRef.current = { ...zoomStateRef.current, containerWidth: w }
        setContainerWidth(w)
        setRenderContainerWidth(w)
        return
      }
      const prevH = lastScrollHeightRef.current
      lastScrollHeightRef.current = h
      if (w !== zoomStateRef.current.containerWidth) {
        if (zoomStateRef.current.zoomMode === 'fit-width') {
          capturePendingAnchor(undefined, undefined, prevH > 0 ? prevH / 2 : undefined)
        }
        zoomStateRef.current = { ...zoomStateRef.current, containerWidth: w }
        setContainerWidth(w)
      }
      clearTimeout(widthDebounceRef.current)
      widthDebounceRef.current = setTimeout(() => {
        setRenderContainerWidth(w)
      }, INTERACTION_SETTLE_MS)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => {
      ro.disconnect()
      clearTimeout(widthDebounceRef.current)
    }
  }, [pdfUrl, capturePendingAnchor])

  useEffect(() => {
    const scrollEl = scrollRef.current
    if (!scrollEl || !doc || numPages <= 0) return undefined
    if (typeof IntersectionObserver === 'undefined') {
      const fallback = new Set(Array.from({ length: Math.min(numPages, 4) }, (_, i) => i + 1))
      viewportSetRef.current = fallback
      prefetchSetRef.current = fallback
      setViewportPages(new Set(fallback))
      setPrefetchPages(new Set(fallback))
      return undefined
    }
    const viewportObserver = new IntersectionObserver(
      (entries) => {
        const nextSet = new Set(viewportSetRef.current)
        for (const e of entries) {
          const pNum = Number(e.target.getAttribute('data-pdf-page'))
          if (!pNum) continue
          if (e.isIntersecting) {
            nextSet.add(pNum)
            visibleRatiosRef.current.set(pNum, e.intersectionRatio)
          } else {
            nextSet.delete(pNum)
            visibleRatiosRef.current.delete(pNum)
          }
        }
        if (!setsEqual(nextSet, viewportSetRef.current)) {
          viewportSetRef.current = nextSet
          setViewportPages(nextSet)
        }
        if (visibleRatiosRef.current.size > 0) {
          let bestPage = currentPageRef.current
          let bestRatio = -1
          for (const [p, r] of visibleRatiosRef.current.entries()) {
            if (r > bestRatio) {
              bestRatio = r
              bestPage = p
            }
          }
          scheduler?.setCenter(bestPage)
          setCurrentPage((prev) => {
            if (prev === bestPage) return prev
            setPageInput(String(bestPage))
            return bestPage
          })
        }
      },
      { root: scrollEl, rootMargin: '0px', threshold: [0, 0.15, 0.5, 0.85] },
    )
    const prefetchObserver = new IntersectionObserver(
      (entries) => {
        const nextSet = new Set(prefetchSetRef.current)
        for (const e of entries) {
          const pNum = Number(e.target.getAttribute('data-pdf-page'))
          if (!pNum) continue
          if (e.isIntersecting) nextSet.add(pNum)
          else nextSet.delete(pNum)
        }
        if (!setsEqual(nextSet, prefetchSetRef.current)) {
          prefetchSetRef.current = nextSet
          setPrefetchPages(nextSet)
        }
      },
      { root: scrollEl, rootMargin: '35% 0px', threshold: 0 },
    )
    viewportObsRef.current = viewportObserver
    prefetchObsRef.current = prefetchObserver
    for (const node of pageNodesRef.current.values()) {
      viewportObserver.observe(node)
      prefetchObserver.observe(node)
    }
    return () => {
      viewportObserver.disconnect()
      prefetchObserver.disconnect()
      if (viewportObsRef.current === viewportObserver) viewportObsRef.current = null
      if (prefetchObsRef.current === prefetchObserver) prefetchObsRef.current = null
    }
  }, [doc, numPages, scheduler])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return undefined
    const onWheel = (e) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      if (!e.deltaY) return
      const zs = zoomStateRef.current
      const existingAnchor = pendingZoomAnchorRef.current
      const anchor = existingAnchor || capturePendingAnchor(e.clientX, e.clientY)
      const effective = computeEffectiveZoomScale({
        zoomMode: zs.zoomMode,
        zoomScale: zs.zoomScale,
        containerWidth: zs.containerWidth,
        baseWidth: zs.defaultBaseWidth,
      })
      const next = computeWheelZoomScale(effective, e.deltaY)
      if (zs.zoomMode === 'fixed' && next === zs.zoomScale) {
        if (!existingAnchor) pendingZoomAnchorRef.current = null
        return
      }
      zoomStateRef.current = { ...zs, zoomMode: 'fixed', zoomScale: next }
      setZoomMode('fixed')
      setZoomScale(next)
      clearTimeout(zoomDebounceRef.current)
      zoomDebounceRef.current = setTimeout(() => {
        setRenderZoomScale(next)
      }, INTERACTION_SETTLE_MS)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
      clearTimeout(zoomDebounceRef.current)
    }
  }, [pdfUrl, capturePendingAnchor])

  const handleMeasureFirstPage = useCallback((width, height) => {
    if (!(width > 0 && height > 0)) return
    setMeasuredFirstPage((prev) =>
      prev && Math.abs(prev.width - width) < 1 && Math.abs(prev.height - height) < 1 ? prev : { width, height },
    )
    setPageSizes((prev) => {
      const existing = prev.get(1)
      if (existing && Math.abs(existing.width - width / BASE_SCALE) < 0.5) return prev
      const next = new Map(prev)
      next.set(1, { width: width / BASE_SCALE, height: height / BASE_SCALE })
      return next
    })
  }, [])

  const registerNode = useCallback((pageNum, el) => {
    const prev = pageNodesRef.current.get(pageNum)
    if (prev && prev !== el) {
      viewportObsRef.current?.unobserve(prev)
      prefetchObsRef.current?.unobserve(prev)
    }
    if (el) {
      pageNodesRef.current.set(pageNum, el)
      viewportObsRef.current?.observe(el)
      prefetchObsRef.current?.observe(el)
    } else {
      pageNodesRef.current.delete(pageNum)
    }
  }, [])

  const scrollToPage = useCallback(
    (targetPage, yFraction = 0) => {
      const clamped = Math.max(1, Math.min(numPagesRef.current || 9999, Math.floor(targetPage)))
      pendingZoomAnchorRef.current = null
      setForcedPage(clamped)
      clearTimeout(forcedTimerRef.current)
      forcedTimerRef.current = setTimeout(() => {
        setForcedPage((prev) => (prev === clamped ? null : prev))
      }, 1500)
      scheduler?.setCenter(clamped)
      setCurrentPage(clamped)
      setPageInput(String(clamped))
      requestAnimationFrame(() => {
        const scrollEl = scrollRef.current
        const pageEl = pageNodesRef.current.get(clamped)
        if (!scrollEl || !pageEl) return
        const top = Math.max(0, pageEl.offsetTop + Math.max(0, yFraction * pageEl.offsetHeight - 84) - 12)
        scrollEl.scrollTo({ top, behavior: 'smooth' })
      })
    },
    [scheduler],
  )

  // Lazy client-side full-text PDF search powered by pdfjs `page.getTextContent()`
  useEffect(() => {
    const q = searchTerm.trim().toLowerCase()
    const runId = ++searchRunRef.current
    if (!q || !doc || numPages <= 0) {
      setSearchHits([])
      setSearchCursor(0)
      setSearchBusy(false)
      return undefined
    }
    setSearchBusy(true)
    const timer = setTimeout(async () => {
      const hits = []
      try {
        for (let p = 1; p <= numPages; p += 1) {
          if (searchRunRef.current !== runId) return
          let cached = pageTextCacheRef.current.get(p)
          if (!cached) {
            const page = await doc.getPage(p)
            const viewport = page.getViewport({ scale: 1 })
            const content = await page.getTextContent()
            cached = { items: content?.items || [], viewport }
            pageTextCacheRef.current.set(p, cached)
            try {
              page.cleanup?.()
            } catch {}
          }
          if (searchRunRef.current !== runId) return
          const { items, viewport } = cached
          for (const item of items) {
            const raw = typeof item?.str === 'string' ? item.str : ''
            if (!raw) continue
            const lower = raw.toLowerCase()
            let fromIdx = 0
            while (fromIdx <= lower.length - q.length) {
              const found = lower.indexOf(q, fromIdx)
              if (found < 0) break
              const rect = buildPdfItemMatchRect(item, found, q.length, viewport)
              if (rect) {
                hits.push({ page: p, bbox: rect })
                if (hits.length >= MAX_WORKSPACE_PDF_SEARCH_HITS) break
              }
              fromIdx = found + Math.max(1, q.length)
            }
            if (hits.length >= MAX_WORKSPACE_PDF_SEARCH_HITS) break
          }
          if (hits.length >= MAX_WORKSPACE_PDF_SEARCH_HITS) break
        }
      } catch {
        // Ignore transient cancellation errors during rapid document switching
      } finally {
        if (searchRunRef.current === runId) {
          setSearchHits(hits)
          setSearchCursor(0)
          setSearchBusy(false)
          if (hits.length > 0) scrollToPage(hits[0].page, hits[0].bbox[1])
        }
      }
    }, 160)
    return () => {
      clearTimeout(timer)
      if (searchRunRef.current === runId) searchRunRef.current += 1
    }
  }, [doc, numPages, searchTerm, scrollToPage])

  const searchRectsByPage = useMemo(() => {
    const map = new Map()
    for (const h of searchHits) {
      let arr = map.get(h.page)
      if (!arr) {
        arr = []
        map.set(h.page, arr)
      }
      arr.push(h.bbox)
    }
    return map
  }, [searchHits])

  const activeSearchHit = searchHits[searchCursor] || null

  const stepZoom = (dir) => {
    clearTimeout(zoomDebounceRef.current)
    const zs = zoomStateRef.current
    const existingAnchor = pendingZoomAnchorRef.current
    const anchor = existingAnchor || capturePendingAnchor()
    const effective = computeEffectiveZoomScale({
      zoomMode: zs.zoomMode,
      zoomScale: zs.zoomScale,
      containerWidth: zs.containerWidth,
      baseWidth: zs.defaultBaseWidth,
    })
    const next = computeSteppedZoomScale(effective, dir)
    if (zs.zoomMode === 'fixed' && next === zs.zoomScale) {
      if (!existingAnchor) pendingZoomAnchorRef.current = null
      return
    }
    zoomStateRef.current = { ...zs, zoomMode: 'fixed', zoomScale: next }
    setZoomMode('fixed')
    setZoomScale(next)
    setRenderZoomScale(next)
  }

  const toggleZoomMode = () => {
    clearTimeout(zoomDebounceRef.current)
    const zs = zoomStateRef.current
    capturePendingAnchor()
    if (zs.zoomMode === 'fit-width') {
      zoomStateRef.current = { ...zs, zoomMode: 'fixed', zoomScale: 1 }
      setZoomMode('fixed')
      setZoomScale(1)
      setRenderZoomScale(1)
    } else {
      const w = scrollRef.current?.clientWidth || zs.containerWidth
      zoomStateRef.current = { ...zs, zoomMode: 'fit-width', containerWidth: w }
      setZoomMode('fit-width')
      setContainerWidth(w)
      setRenderContainerWidth(w)
    }
  }

  const jumpSearch = (delta) => {
    if (!searchHits.length) return
    const next = (searchCursor + delta + searchHits.length) % searchHits.length
    setSearchCursor(next)
    scrollToPage(searchHits[next].page, searchHits[next].bbox[1])
  }

  const effectivePct = Math.round(
    computeEffectiveZoomScale({
      zoomMode,
      zoomScale,
      containerWidth,
      baseWidth: defaultPageSize.width,
    }) * 100,
  )

  return (
    <div
      ref={rootRef}
      className="pdf-workspace uaw-pdf-preview"
      data-uaw-pdf-preview=""
      data-uaw-pdf-pages={numPages || 0}
      tabIndex={-1}
    >
      <div className="pdf-toolbar uaw-pdf-toolbar" role="toolbar" aria-label="PDF 预览工具栏">
        <div className="pdf-tool-group">
          <button
            type="button"
            className="uaw-pdf-btn"
            aria-label="上一页"
            title="上一页"
            disabled={!numPages || currentPage <= 1}
            onClick={() => scrollToPage(currentPage - 1)}
          >
            ‹
          </button>
          <form
            className="pdf-page-jump"
            onSubmit={(e) => {
              e.preventDefault()
              const n = Number(pageInput)
              if (n >= 1 && n <= numPages) scrollToPage(n)
              else setPageInput(String(currentPage))
            }}
          >
            <input
              aria-label="PDF 页码"
              value={pageInput}
              disabled={!numPages}
              onChange={(e) => setPageInput(e.target.value)}
              onCompositionStart={pageIme.onCompositionStart}
              onCompositionUpdate={pageIme.onCompositionUpdate}
              onCompositionEnd={pageIme.onCompositionEnd}
              onBlur={() => {
                pageIme.reset()
                setPageInput(String(currentPage))
              }}
              onKeyDown={(e) => {
                if (pageIme.shouldIgnoreKeyDown(e)) e.stopPropagation()
              }}
            />
            <span className="uaw-tabular">/ {numPages || '…'}</span>
          </form>
          <button
            type="button"
            className="uaw-pdf-btn"
            aria-label="下一页"
            title="下一页"
            disabled={!numPages || currentPage >= numPages}
            onClick={() => scrollToPage(currentPage + 1)}
          >
            ›
          </button>
        </div>

        <div className="pdf-tool-group">
          <button
            type="button"
            className="uaw-pdf-btn"
            aria-label="缩小 PDF"
            title="缩小"
            disabled={!numPages}
            onClick={() => stepZoom(-1)}
          >
            −
          </button>
          <button
            type="button"
            className="uaw-pdf-btn pdf-zoom-readout uaw-tabular"
            data-uaw-pdf-zoom-mode={zoomMode}
            title={zoomMode === 'fit-width' ? `切换适应宽度 / 100%（当前 ${effectivePct}%）` : '切换适应宽度 / 100%'}
            disabled={!numPages}
            onClick={toggleZoomMode}
          >
            {zoomMode === 'fit-width' ? `适宽` : `${Math.round(zoomScale * 100)}%`}
          </button>
          <button
            type="button"
            className="uaw-pdf-btn"
            aria-label="放大 PDF"
            title="放大"
            disabled={!numPages}
            onClick={() => stepZoom(1)}
          >
            +
          </button>
        </div>

        <div className="pdf-tool-group pdf-tool-right">
          <button
            type="button"
            className={'uaw-pdf-btn' + (searchOpen ? ' is-active' : '')}
            data-uaw-pdf-search-toggle=""
            aria-pressed={searchOpen}
            title="在 PDF 中搜索（⌘F）"
            disabled={!numPages}
            onClick={() => {
              const next = !searchOpen
              setSearchOpen(next)
              if (next) requestAnimationFrame(() => searchInputRef.current?.focus())
              else setSearchTerm('')
            }}
          >
            搜索
          </button>
        </div>
      </div>

      {searchOpen && (
        <div className="pdf-searchbar uaw-pdf-searchbar" data-uaw-pdf-searchbar="">
          <input
            ref={searchInputRef}
            aria-label="在 PDF 中搜索文本"
            placeholder="输入关键词检索 PDF 全文…"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            onCompositionStart={searchIme.onCompositionStart}
            onCompositionUpdate={searchIme.onCompositionUpdate}
            onCompositionEnd={searchIme.onCompositionEnd}
            onBlur={searchIme.reset}
            onKeyDown={(e) => {
              if (searchIme.shouldIgnoreKeyDown(e)) return
              if (e.key === 'Enter') {
                e.preventDefault()
                jumpSearch(e.shiftKey ? -1 : 1)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setSearchOpen(false)
                setSearchTerm('')
              }
            }}
          />
          {searchTerm.trim() && (
            <small className="pdf-search-count uaw-tabular" data-uaw-pdf-search-count="">
              {searchBusy
                ? '检索中…'
                : searchHits.length
                  ? `${searchCursor + 1} / ${searchHits.length}${searchHits.length >= MAX_WORKSPACE_PDF_SEARCH_HITS ? '+' : ''}`
                  : '无匹配'}
            </small>
          )}
          <button type="button" className="uaw-pdf-btn" disabled={!searchHits.length} onClick={() => jumpSearch(-1)}>
            上一个
          </button>
          <button type="button" className="uaw-pdf-btn" disabled={!searchHits.length} onClick={() => jumpSearch(1)}>
            下一个
          </button>
          <button
            type="button"
            className="uaw-pdf-btn"
            aria-label="关闭 PDF 搜索"
            onClick={() => {
              setSearchOpen(false)
              setSearchTerm('')
            }}
          >
            ×
          </button>
        </div>
      )}

      <div ref={scrollRef} className="pdf-scroll uaw-pdf-scroll" data-pdf-viewer="">
        {loading && (
          <div className="pdf-state">
            <div className="uaw-files-preview-state" role="status">
              <span className="uaw-spin-xs" />
              <span>正在加载 PDF{name ? `：${name}` : ''}…</span>
            </div>
          </div>
        )}
        {loadError && (
          <div className="pdf-state">
            <div className="uaw-media-error-card" role="alert">
              <p>{loadError}</p>
              <div className="uaw-media-actions">
                <button
                  type="button"
                  className="uaw-tiny-btn is-accent"
                  onClick={() => setReloadNonce((n) => n + 1)}
                >
                  重试
                </button>
                {onOpenExternal && (
                  <button type="button" className="uaw-tiny-btn" onClick={onOpenExternal}>
                    用系统默认应用打开
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
        {doc && scheduler && numPages > 0 && (
          <div className="pdf-pages">
            {Array.from({ length: numPages }, (_, idx) => {
              const pNum = idx + 1
              const meta = pageSizes.get(pNum) || null
              const pageSearchRects = searchRectsByPage.get(pNum) || EMPTY_RECTS
              const activeRects =
                activeSearchHit && activeSearchHit.page === pNum ? [activeSearchHit.bbox] : EMPTY_RECTS
              const isForced = forcedPage === pNum || activeSearchHit?.page === pNum
              const isAdjacent = Math.abs(pNum - currentPage) === 1
              const renderTier = isForced
                ? 0
                : viewportPages.has(pNum)
                  ? 1
                  : prefetchPages.has(pNum) || isAdjacent
                    ? 2
                    : -1
              return (
                <PdfPage
                  key={pNum}
                  doc={doc}
                  scheduler={scheduler}
                  pageNumber={pNum}
                  pageMeta={meta}
                  defaultPageSize={defaultPageSize}
                  zoomMode={zoomMode}
                  zoomScale={zoomScale}
                  renderZoomScale={renderZoomScale}
                  containerWidth={containerWidth}
                  renderContainerWidth={renderContainerWidth}
                  renderTier={renderTier}
                  highlightRects={EMPTY_RECTS}
                  highlightQuote=""
                  searchRects={pageSearchRects}
                  activeSearchRects={activeRects}
                  pageFlash={false}
                  onMeasureFirstPage={pNum === 1 ? handleMeasureFirstPage : undefined}
                  registerNode={registerNode}
                />
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
