import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getDocument, PDFWorker, TextLayer } from 'pdfjs-dist'
import { DocumentDialog } from '../shell/workbench.jsx'
import { createImeCompositionTracker } from '../shell/ime-guard.mjs'
import {
  findBestBlockForSelection,
  findMatchingBlocks,
  findMatchingSpanIndices,
  normalizePdfSelection,
} from './pdf-match.mjs'

const MAX_CANVAS_PIXELS = 16_777_216
const BASE_SCALE = 96 / 72
const ZOOM_STEPS = [0.6, 0.75, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2, 2.5]
const EXCERPT_LIMIT = 4000

const workerCodeCache = new Map()
const binaryAssetCache = new Map()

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
  const [pdfRes, workerCode] = await Promise.all([
    fetch(pdfUrl, { signal }),
    fetchWorkerCode(binding),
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

  const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }))
  const nativeWorker = new Worker(blobUrl, { type: 'module', name: 'library-pdfjs' })
  let bridge
  let loadingTask
  let disposed = false

  const dispose = async () => {
    if (disposed) return
    disposed = true
    try {
      await loadingTask?.destroy?.()
    } catch {}
    try {
      bridge?.destroy?.()
    } catch {}
    try {
      nativeWorker.terminate()
    } catch {}
    URL.revokeObjectURL(blobUrl)
  }

  try {
    bridge = PDFWorker.create({ port: nativeWorker })
    loadingTask = getDocument({
      data: bytes,
      worker: bridge,
      BinaryDataFactory: createBinaryDataFactory(binding),
      cMapPacked: true,
      useWorkerFetch: false,
      enableXfa: false,
      stopAtErrors: false,
    })
    const doc = await loadingTask.promise
    if (signal.aborted) {
      await dispose()
      signal.throwIfAborted()
    }
    return { doc, dispose }
  } catch (err) {
    await dispose()
    throw err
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
  pageNumber,
  pageMeta,
  defaultAspect,
  zoomMode,
  zoomScale,
  containerWidth,
  forceRender,
  highlightRects,
  highlightQuote,
  searchRects,
  pageFlash,
  onVisible,
  registerNode,
}) {
  const hostRef = useRef(null)
  const canvasRef = useRef(null)
  const textHostRef = useRef(null)
  const textItemsRef = useRef({ divs: [], strs: [] })
  const textLayerRef = useRef(null)
  const renderQueueRef = useRef(Promise.resolve())
  const renderedScaleRef = useRef(null)

  const [requested, setRequested] = useState(pageNumber <= 2 || forceRender)
  const [visible, setVisible] = useState(pageNumber <= 2)
  const [status, setStatus] = useState('idle') // idle | ready | error
  const [errorMsg, setErrorMsg] = useState('')
  const [intrinsicSize, setIntrinsicSize] = useState(() =>
    pageMeta?.width && pageMeta?.height
      ? { width: pageMeta.width * BASE_SCALE, height: pageMeta.height * BASE_SCALE }
      : null,
  )
  const [textVersion, setTextVersion] = useState(0)

  useEffect(() => {
    registerNode(pageNumber, hostRef.current)
    return () => registerNode(pageNumber, null)
  }, [pageNumber, registerNode])

  useEffect(() => {
    if (forceRender) setRequested(true)
  }, [forceRender])

  useEffect(() => {
    const node = hostRef.current
    if (!node || typeof IntersectionObserver === 'undefined') {
      setRequested(true)
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const hit = entries.some((e) => e.isIntersecting)
        setVisible(hit)
        if (hit) {
          setRequested(true)
        }
      },
      { rootMargin: '120% 0px' },
    )
    observer.observe(node)

    const currentObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) onVisible(pageNumber, e.intersectionRatio)
        }
      },
      { threshold: [0.15, 0.5, 0.85] },
    )
    currentObserver.observe(node)
    return () => {
      observer.disconnect()
      currentObserver.disconnect()
    }
  }, [pageNumber, onVisible])

  const displayWidth = useMemo(() => {
    const avail = Math.max(260, (containerWidth || 680) - 32)
    if (zoomMode === 'fit-width') return Math.round(avail)
    const baseW = intrinsicSize?.width || 612 * BASE_SCALE
    return Math.round(baseW * zoomScale)
  }, [containerWidth, zoomMode, zoomScale, intrinsicSize])

  const displayHeight = useMemo(() => {
    if (intrinsicSize) return Math.round((displayWidth * intrinsicSize.height) / intrinsicSize.width)
    return Math.round(displayWidth / defaultAspect)
  }, [displayWidth, intrinsicSize, defaultAspect])

  const effectiveZoom = intrinsicSize ? displayWidth / intrinsicSize.width : zoomScale

  useEffect(() => {
    if (!requested || !doc) return
    const roundedZoom = Math.round(effectiveZoom * 20) / 20
    if (renderedScaleRef.current !== null && (!visible || Math.abs(renderedScaleRef.current - roundedZoom) < 0.04)) {
      return
    }
    const ac = new AbortController()
    const { signal } = ac
    let renderTask = null
    let nextTextLayer = null

    renderQueueRef.current = renderQueueRef.current
      .then(async () => {
        if (signal.aborted) return
        const page = await doc.getPage(pageNumber)
        try {
          if (signal.aborted) return
          const viewport = page.getViewport({ scale: BASE_SCALE })
          setIntrinsicSize((prev) =>
            prev && Math.abs(prev.width - viewport.width) < 1 && Math.abs(prev.height - viewport.height) < 1
              ? prev
              : { width: viewport.width, height: viewport.height },
          )
          const dpr = Math.max(1, window.devicePixelRatio || 1)
          const desiredRatio = dpr * Math.max(0.5, roundedZoom)
          const maxRatio = Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, viewport.width * viewport.height))
          const ratio = Math.min(desiredRatio, maxRatio)

          const offscreen = document.createElement('canvas')
          offscreen.width = Math.max(1, Math.floor(viewport.width * ratio))
          offscreen.height = Math.max(1, Math.floor(viewport.height * ratio))

          renderTask = page.render({
            canvas: offscreen,
            viewport,
            transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
          })

          let textPromise = Promise.resolve()
          let detachedContainer = null
          if (!textLayerRef.current && textHostRef.current) {
            detachedContainer = document.createElement('div')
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
            textPromise = nextTextLayer.render().then(() => {
              if (signal.aborted) return
              const endOfContent = document.createElement('div')
              endOfContent.className = 'endOfContent'
              detachedContainer.append(endOfContent)
            })
          }

          await Promise.all([renderTask.promise, textPromise])
          if (signal.aborted) {
            offscreen.width = 0
            offscreen.height = 0
            nextTextLayer?.cancel?.()
            return
          }

          const targetCanvas = canvasRef.current
          if (targetCanvas) {
            const ctx2d = targetCanvas.getContext('2d')
            if (ctx2d) {
              targetCanvas.width = offscreen.width
              targetCanvas.height = offscreen.height
              ctx2d.drawImage(offscreen, 0, 0)
            }
          }
          offscreen.width = 0
          offscreen.height = 0

          if (detachedContainer && nextTextLayer && textHostRef.current && !textLayerRef.current) {
            textHostRef.current.replaceChildren(detachedContainer)
            textLayerRef.current = { layer: nextTextLayer, container: detachedContainer, viewport }
            textItemsRef.current = {
              divs: nextTextLayer.textDivs || [],
              strs: nextTextLayer.textContentItemsStr || [],
            }
            const hostW = textHostRef.current.getBoundingClientRect().width || displayWidth
            detachedContainer.style.scale = String(hostW / viewport.width)
            setTextVersion((v) => v + 1)
          }

          renderedScaleRef.current = roundedZoom
          setStatus('ready')
          setErrorMsg('')
        } finally {
          page.cleanup()
        }
      })
      .catch((err) => {
        if (signal.aborted || err?.name === 'RenderingCancelledException') return
        setStatus('error')
        setErrorMsg(err?.message || '页面渲染失败')
      })

    return () => {
      ac.abort()
      try {
        renderTask?.cancel?.()
      } catch {}
      try {
        nextTextLayer?.cancel?.()
      } catch {}
    }
  }, [doc, pageNumber, requested, visible, effectiveZoom])

  // Keep TextLayer scale synced with displayed sheet width
  useLayoutEffect(() => {
    const entry = textLayerRef.current
    if (!entry || !textHostRef.current) return
    const sync = () => {
      const w = textHostRef.current?.getBoundingClientRect().width
      if (w > 0 && entry.viewport?.width > 0) {
        entry.container.style.scale = String(w / entry.viewport.width)
      }
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(textHostRef.current)
    return () => ro.disconnect()
  }, [textVersion, displayWidth])

  // Cleanup text layer on unmount
  useEffect(() => {
    return () => {
      try {
        textLayerRef.current?.layer?.cancel?.()
      } catch {}
      textLayerRef.current = null
    }
  }, [])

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

export function PdfReader({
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
  const latestPropsRef = useRef({ onSelectionFinished, onPageChange, pdfIndex: null })

  const [doc, setDoc] = useState(null)
  const [numPages, setNumPages] = useState(0)
  const [loadError, setLoadError] = useState('')
  const [loading, setLoading] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [pdfIndex, setPdfIndex] = useState(null)

  const [currentPage, setCurrentPage] = useState(1)
  const [pageInput, setPageInput] = useState('1')
  const [zoomMode, setZoomMode] = useState('fit-width') // 'fit-width' | 'fixed'
  const [zoomScale, setZoomScale] = useState(1)
  const [containerWidth, setContainerWidth] = useState(720)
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

  latestPropsRef.current = { onSelectionFinished, onPageChange, pdfIndex }

  // Load PDF document via pdfjs-dist Worker
  useEffect(() => {
    if (!src?.pdf || !pdfUrl) {
      setDoc(null)
      setNumPages(0)
      setLoadError('')
      setLoading(false)
      return
    }
    const ac = new AbortController()
    let handle = null
    setLoading(true)
    setLoadError('')
    setDoc(null)
    setNumPages(0)
    setCurrentPage(1)
    setPageInput('1')
    openPdfDocument(pdfUrl, binding, ac.signal)
      .then((opened) => {
        if (ac.signal.aborted) {
          void opened.dispose()
          return
        }
        handle = opened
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

  // Track scroll container width for crisp fit-width rendering
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = () => {
      const w = el.clientWidth
      if (w > 0) setContainerWidth(w)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [src?.pdf])

  const pageMap = useMemo(() => {
    const map = new Map()
    for (const entry of pdfIndex?.pages || []) map.set(entry.page, entry)
    return map
  }, [pdfIndex])

  const defaultAspect = useMemo(() => {
    const first = pdfIndex?.pages?.[0]
    if (first?.width > 0 && first?.height > 0) return first.width / first.height
    return 612 / 792
  }, [pdfIndex])

  const registerNode = useCallback((pageNum, el) => {
    if (el) pageNodesRef.current.set(pageNum, el)
    else pageNodesRef.current.delete(pageNum)
  }, [])

  const handlePageVisible = useCallback((pageNum, ratio) => {
    visibleRatiosRef.current.set(pageNum, ratio)
    let bestPage = pageNum
    let bestRatio = -1
    for (const [p, r] of visibleRatiosRef.current.entries()) {
      if (r > bestRatio) {
        bestRatio = r
        bestPage = p
      }
    }
    setCurrentPage((prev) => {
      if (prev === bestPage) return prev
      setPageInput(String(bestPage))
      latestPropsRef.current.onPageChange?.(bestPage)
      return bestPage
    })
  }, [])

  const scrollToPage = useCallback((targetPage, yFraction = 0) => {
    const clamped = Math.max(1, Math.min(numPages || 9999, Math.floor(targetPage)))
    setForcedPage(clamped)
    setCurrentPage(clamped)
    setPageInput(String(clamped))
    latestPropsRef.current.onPageChange?.(clamped)
    requestAnimationFrame(() => {
      const scrollEl = scrollRef.current
      const pageEl = pageNodesRef.current.get(clamped)
      if (!scrollEl || !pageEl) return
      const top = pageEl.offsetTop + Math.max(0, yFraction * pageEl.offsetHeight - 84)
      scrollEl.scrollTo({ top: Math.max(0, top - 12), behavior: 'smooth' })
    })
  }, [numPages])

  // Handle incoming citation jump from Agent Chat or Excerpt click
  useEffect(() => {
    if (!citation || !citation.page) return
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
  }, [citation, numPages, pageMap, scrollToPage])

  // Ctrl/Cmd + Wheel zoom inside PDF viewport
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onWheel = (e) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      setZoomMode('fixed')
      setZoomScale((prev) => {
        const next = prev * (e.deltaY < 0 ? 1.1 : 0.9)
        return Math.round(Math.max(0.5, Math.min(3, next)) * 100) / 100
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [src?.pdf])

  // Cmd/Ctrl+F opens in-PDF search while focus is in PDF pane
  useEffect(() => {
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
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f' && scrollRef.current?.closest('.pdf-workspace')?.contains(document.activeElement)) {
        e.preventDefault()
        setSearchOpen(true)
        requestAnimationFrame(() => searchInputRef.current?.focus())
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [searchOpen, activeCite, onClearCitation])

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

  // Selection detection & floating quote bubble (reusing journal-editor.jsx UX)
  useEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    let pointerId = null

    const finishSelection = (event) => {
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
      const pageNum = Number(pageHost?.getAttribute('data-pdf-page')) || currentPage || 1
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
    const hideBubble = () => setBubble(null)

    scroller.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('pointerup', onPointerUp, true)
    document.addEventListener('pointerdown', onDismiss, true)
    scroller.addEventListener('scroll', hideBubble, { passive: true })
    window.addEventListener('resize', hideBubble)
    return () => {
      scroller.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('pointerup', onPointerUp, true)
      document.removeEventListener('pointerdown', onDismiss, true)
      scroller.removeEventListener('scroll', hideBubble)
      window.removeEventListener('resize', hideBubble)
    }
  }, [currentPage, src?.pdf])

  function stepZoom(dir) {
    setZoomMode('fixed')
    setZoomScale((prev) => {
      if (dir > 0) return ZOOM_STEPS.find((z) => z > prev + 0.02) ?? ZOOM_STEPS.at(-1)
      return [...ZOOM_STEPS].reverse().find((z) => z < prev - 0.02) ?? ZOOM_STEPS[0]
    })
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
    <div className="pdf-workspace" tabIndex={-1}>
      <div className="pdf-toolbar" role="toolbar" aria-label="PDF 阅读工具栏">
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
            title="切换适应宽度 / 100%"
            onClick={() => {
              if (zoomMode === 'fit-width') {
                setZoomMode('fixed')
                setZoomScale(1)
              } else {
                setZoomMode('fit-width')
              }
            }}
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
          <select
            aria-label="PDF 划词引用模式"
            title="划词引用模式：自动跟随（1 段）或手动追加"
            value={quoteMode}
            onChange={(e) => onChangeQuoteMode(e.target.value)}
          >
            <option value="auto">划词: 跟随</option>
            <option value="manual">划词: 手动</option>
          </select>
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
        {doc && numPages > 0 && (
          <div className="pdf-pages">
            {Array.from({ length: numPages }, (_, idx) => {
              const pNum = idx + 1
              const meta = pageMap.get(pNum)
              const isCitePage = activeCite?.page === pNum
              const citeInfo = isCitePage ? getPageRectsForCitation(meta, activeCite) : { rects: [], mode: 'none' }
              const pageSearchRects = searchHits.filter((h) => h.page === pNum).map((h) => h.bbox)
              return (
                <PdfPage
                  key={pNum}
                  doc={doc}
                  pageNumber={pNum}
                  pageMeta={meta}
                  defaultAspect={defaultAspect}
                  zoomMode={zoomMode}
                  zoomScale={zoomScale}
                  containerWidth={containerWidth}
                  forceRender={forcedPage === pNum || isCitePage}
                  highlightRects={citeInfo.rects}
                  highlightQuote={isCitePage ? activeCite.quote : ''}
                  searchRects={pageSearchRects}
                  pageFlash={isCitePage && !citeInfo.rects.length}
                  onVisible={handlePageVisible}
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
