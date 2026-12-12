import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PaperIndex } from '../paper-index/index.mjs'
import { Research, registerResearch, sessionFor } from '../workspace/library/research.mjs'
import { hash } from '../workspace/library/paper-catalog.mjs'
import {
  findBestBlockForSelection,
  findMatchingBlocks,
  findMatchingSpanIndices,
  formatCitationHref,
  normalizePdfSelection,
  parseCitationHref,
} from '../workspace/library/pdf-match.mjs'
import {
  deriveDownloadUrl,
  getPdfBboxIndex,
  resolvePdfjsAsset,
  savePdfBytesForPaper,
  scanLocalPdfs,
} from '../workspace/library/pdf-binding.mjs'
import { createPdfRenderScheduler } from '../workspace/library/pdf-scheduler.mjs'

function makeSamplePdf(outputPath) {
  execFileSync('python3', [
    '-c',
    `
import fitz, sys
doc = fitz.open()
p1 = doc.new_page(width=612, height=792)
p1.insert_text((72, 90), "MapReduce: Simplified Data Processing on Large Clusters", fontsize=16)
p1.insert_text((72, 160), "Abstract: MapReduce is a programming model and an associated implementation for processing and generating large data sets.", fontsize=11)
p1.insert_text((72, 260), "Users specify a map function that processes a key/value pair to generate a set of intermediate key/value pairs.", fontsize=11)
p2 = doc.new_page(width=612, height=792)
p2.insert_text((72, 90), "Section 2 Programming Model", fontsize=14)
p2.insert_text((72, 160), "Fault tolerance is achieved by re-executing failed map and reduce tasks on worker machines.", fontsize=11)
doc.save(sys.argv[1])
`,
    outputPath,
  ])
}

test('citation URL parsing, formatting, PDF text normalization, and fuzzy block/span matching', () => {
  assert.deepEqual(parseCitationHref('https://pdf.local/cite?p=3&b=4&q=MapReduce'), {
    page: 3,
    blocks: [4],
    quote: 'MapReduce',
  })
  assert.deepEqual(parseCitationHref('https://pdf.local/cite?page=2&block=3-5'), {
    page: 2,
    blocks: [3, 4, 5],
    quote: '',
  })
  assert.deepEqual(parseCitationHref('https://pdf.local/cite?p=1&b=2,4'), {
    page: 1,
    blocks: [2, 4],
    quote: '',
  })
  assert.equal(parseCitationHref('https://arxiv.org/abs/2501.00001'), null)
  assert.equal(parseCitationHref('https://pdf.local/cite?p=0'), null)

  const href = formatCitationHref({ page: 4, blocks: [2, 3], quote: 'fault tolerance' })
  assert.deepEqual(parseCitationHref(href), { page: 4, blocks: [2, 3], quote: 'fault tolerance' })

  assert.equal(
    normalizePdfSelection('implemen-\ntation for pro-\ncessing data\n\nSecond paragraph\nline two'),
    'implementation for processing data\n\nSecond paragraph line two',
  )
  assert.equal(normalizePdfSelection('这是一段\n跨行中文测试'), '这是一段跨行中文测试')

  const blocks = [
    { b: 1, text: 'MapReduce: Simplified Data Processing on Large Clusters', bbox: [0.1, 0.1, 0.9, 0.15] },
    {
      b: 2,
      text: 'MapReduce is a programming model and an associated implementation for processing large data sets.',
      bbox: [0.1, 0.2, 0.9, 0.3],
    },
    {
      b: 3,
      text: 'Fault tolerance is achieved by re-executing failed map and reduce tasks on worker machines.',
      bbox: [0.1, 0.35, 0.9, 0.45],
    },
  ]
  assert.deepEqual(findMatchingBlocks(blocks, 'programming model and an associated implementation')?.blocks, [2])
  assert.deepEqual(findMatchingBlocks(blocks, 're-executing failed map reduce tasks worker')?.blocks, [3])
  assert.equal(findBestBlockForSelection(blocks, 'Fault tolerance is achieved by re-executing'), 3)

  const spans = ['MapReduce', ' is a ', 'programming model', ' for ', 'large clusters.']
  assert.deepEqual(findMatchingSpanIndices(spans, 'programming model for large'), [2, 3, 4])
})

test('PDF auto-binding, manual bind/upload, PyMuPDF bbox index, excerpts context, and pdfjs asset guard', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'paper-pdf-reader-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'papers/systems'), { recursive: true })
  const autoPdf = join(root, 'papers/systems/01_MapReduce_2504.99999v2.pdf')
  const altPdf = join(root, 'papers/systems/Alternative.pdf')
  makeSamplePdf(autoPdf)
  makeSamplePdf(altPdf)

  // Verify PyMuPDF block/bbox extraction and caching
  const idx = await getPdfBboxIndex(root, autoPdf)
  assert.equal(idx.engine, 'pymupdf')
  assert.equal(idx.numPages, 2)
  assert.ok(idx.pages[0].blocks.length >= 2)
  assert.equal(idx.pages[0].blocks[0].bbox.length, 4)

  // Verify PDF.js asset resolver serves real local worker and rejects traversal
  const workerAsset = await resolvePdfjsAsset('worker', 'pdf.worker.min.mjs')
  assert.match(workerAsset.mime, /javascript/)
  await assert.rejects(resolvePdfjsAsset('worker', '../package.json'), /无效|不允许/)
  await assert.rejects(resolvePdfjsAsset('unknown', 'foo'), /无效/)

  // Verify arXiv URL derivation
  assert.equal(
    deriveDownloadUrl({ paperId: 'arxiv:2504.99999', urls: ['https://arxiv.org/abs/2504.99999v1'] }),
    'https://arxiv.org/pdf/2504.99999v1.pdf',
  )

  // Wire registerResearch routes to test full Host lifecycle
  const routes = {}
  const contexts = {}
  const mockCtx = {
    connection: { fetch: { register: (r) => { routes[r.path] = r } } },
    systemPrompt: { context: (c) => { contexts[c.name] = c } },
    tools: { register: () => {} },
    sessions: new Map(),
    agents: new Map(),
  }
  const paperIndex = new PaperIndex(root)
  const work = new Research(paperIndex, mockCtx)
  const pid = hash('arxiv:2504.99999')
  work.catalog.pdfInventory = await scanLocalPdfs(root)
  work.catalog.items.set(pid, {
    id: pid,
    title: 'MapReduce: Simplified Data Processing on Large Clusters',
    paperId: 'arxiv:2504.99999',
    urls: ['https://arxiv.org/abs/2504.99999'],
    meta: {},
    tags: [],
    managed: [],
    queue: [],
    archive: [],
  })
  work.catalog.expires = Infinity
  registerResearch(mockCtx, paperIndex, () => true, () => {}, undefined, { work })

  const post = async (op, args = {}) =>
    (
      await routes['/api/siling.research'].fetch(
        new Request('http://local/api/siling.research', {
          method: 'POST',
          body: JSON.stringify({ session: 'b', op, paper: pid, ...args }),
        }),
      )
    ).json()

  // 1. Auto-matched PDF appears in detail.src & card.hasPdf
  const detail = await post('detail')
  assert.equal(detail.card.hasPdf, true)
  assert.equal(detail.src.pdf, true)
  assert.equal(detail.src.pdfSource, 'auto')
  assert.equal(detail.src.pdfPath, 'papers/systems/01_MapReduce_2504.99999v2.pdf')
  assert.ok(detail.chatPrompts.read.includes('siling_research(op: "skill", kind: "deep")'))
  assert.ok(!detail.chatPrompts.read.includes('pdf.local/cite'))

  // 2. Agent source read returns [p1-bY] indexed text for exact citation grounding
  const srcPage = await work.apply({ op: 'source', paper: pid, section: 1 }, true)
  assert.equal(srcPage.indexed, true)
  assert.equal(srcPage.total, 2)
  assert.match(srcPage.items[0].text, /\[p1-b1\]/)

  // 3. pdfIndex endpoint returns page blocks + normalized bboxes
  const pdfIdxRes = await post('pdfIndex')
  assert.equal(pdfIdxRes.numPages, 2)
  assert.ok(pdfIdxRes.pages[1].blocks.some((b) => b.text.includes('Fault tolerance')))

  // 4. pdfCandidates & manual pdfBind override + clear
  const cands = await post('pdfCandidates', { query: 'Alternative' })
  assert.equal(cands.items.length, 1)
  await post('pdfBind', { path: 'papers/systems/Alternative.pdf' })
  // Refresh kept item in test catalog
  work.catalog.expires = Infinity
  const boundDetail = await post('detail')
  assert.equal(boundDetail.src.pdfSource, 'manual')
  assert.equal(boundDetail.src.pdfPath, 'papers/systems/Alternative.pdf')

  // 5. Upload PDF route validates %PDF- magic header and binds uploaded copy
  const sampleBytes = await readFile(autoPdf)
  const uploadRes = await routes['/api/siling.paper-pdf-upload'].fetch(
    new Request(`http://local/api/siling.paper-pdf-upload?session=b&paper=${pid}&name=UploadedPaper.pdf`, {
      method: 'POST',
      body: sampleBytes,
    }),
  )
  assert.equal(uploadRes.status, 200)
  const uploadJson = await uploadRes.json()
  assert.match(uploadJson.bound, /^data\/user\/paper-pdfs\//)
  await assert.rejects(
    savePdfBytesForPaper(root, { id: pid, title: 'Bad' }, 'fake.pdf', Buffer.from('not a pdf')),
    /有效的 PDF/,
  )

  // 6. Excerpts & selection context sync with monotonic version + prompt context injection
  work.catalog.expires = Infinity
  const ctx1 = await post('context', {
    view: 'PDF',
    page: 2,
    selection: 'Fault tolerance is achieved by re-executing',
    selectionPage: 2,
    selectionBlock: 2,
    excerpts: [{ text: 'MapReduce is a programming model', page: 1, block: 2 }],
    contextVersion: 10,
  })
  assert.equal(ctx1.ok, true)
  const stale = await post('context', { view: 'PDF', selection: 'stale', contextVersion: 5 })
  assert.equal(stale.superseded, true)
  const injected = contexts['siling:paper'].text({
    agent: { session: { id: sessionFor(pid), cwd: root } },
  })
  assert.match(injected, /MapReduce is a programming model/)
  assert.match(injected, /Fault tolerance is achieved/)
  assert.match(injected, /pdf\.local\/cite/)

  // 7. pdfjs-asset route serves legacy worker for Safari/WKWebView compatibility
  assert.match(workerAsset.filePath, /legacy\/build\/pdf\.worker\.min\.mjs$/)
  const assetRes = await routes['/api/siling.pdfjs-asset'].fetch(
    new Request('http://local/api/siling.pdfjs-asset?session=b&kind=worker&file=pdf.worker.min.mjs'),
  )
  assert.equal(assetRes.status, 200)
  assert.ok((await assetRes.text()).length > 1000)

  // 8. paper-asset route supports Content-Length, ETag/304, HEAD, and HTTP 206 byte ranges
  work.catalog.expires = Infinity
  const headRes = await routes['/api/siling.paper-asset'].fetch(
    new Request(`http://local/api/siling.paper-asset?session=b&paper=${pid}`, { method: 'HEAD' }),
  )
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('accept-ranges'), 'bytes')
  const totalLen = Number(headRes.headers.get('content-length'))
  const etag = headRes.headers.get('etag')
  assert.ok(totalLen > 100 && etag)

  const notModRes = await routes['/api/siling.paper-asset'].fetch(
    new Request(`http://local/api/siling.paper-asset?session=b&paper=${pid}`, {
      headers: { 'If-None-Match': etag },
    }),
  )
  assert.equal(notModRes.status, 304)

  const rangeRes = await routes['/api/siling.paper-asset'].fetch(
    new Request(`http://local/api/siling.paper-asset?session=b&paper=${pid}`, {
      headers: { Range: 'bytes=0-15' },
    }),
  )
  assert.equal(rangeRes.status, 206)
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-15/${totalLen}`)
  assert.equal(rangeRes.headers.get('content-length'), '16')
  const sliceBuf = Buffer.from(await rangeRes.arrayBuffer())
  assert.equal(sliceBuf.length, 16)
  assert.ok(sliceBuf.toString('latin1').startsWith('%PDF-'))

  const badRangeRes = await routes['/api/siling.paper-asset'].fetch(
    new Request(`http://local/api/siling.paper-asset?session=b&paper=${pid}`, {
      headers: { Range: `bytes=${totalLen + 10}-${totalLen + 20}` },
    }),
  )
  assert.equal(badRangeRes.status, 416)
})

test('PDF render scheduler enforces priority, preemption, same-key upgrades, cancellation, and LRU eviction', async () => {
  const sched = createPdfRenderScheduler({ maxConcurrent: 1, maxRetained: 3, keepRadius: 1 })
  const started = []
  const aborted = []
  const resolvers = new Map()

  const makeJob = (page) => (signal) =>
    new Promise((resolve) => {
      started.push(page)
      const done = () => resolve()
      signal.addEventListener(
        'abort',
        () => {
          aborted.push(page)
          done()
        },
        { once: true },
      )
      resolvers.set(page, done)
    })

  const tick = () => new Promise((r) => setTimeout(r, 10))

  // 1. Coalescing within same commit: prefetch page 34 queued before visible page 35 -> 35 runs first without starting 34
  sched.setCenter(35)
  sched.setPinned(34, true)
  sched.schedule(34, 2, makeJob(34), 'fw:30')
  sched.setPinned(35, true)
  sched.schedule(35, 1, makeJob(35), 'fw:30')
  await tick()
  assert.deepEqual(started, [35])
  assert.deepEqual(aborted, [])

  // Same jobKey upgrade on active page 35 must NOT abort it
  sched.schedule(35, 0, makeJob(35), 'fw:30')
  await tick()
  assert.deepEqual(aborted, [])

  // Finish page 35 -> queued prefetch page 34 now runs
  resolvers.get(35)()
  await tick()
  assert.deepEqual(started, [35, 34])

  // Higher-priority viewport page 10 arrives -> preempts active prefetch page 34
  sched.setCenter(10)
  sched.setPinned(10, true)
  sched.schedule(10, 1, makeJob(10), 'fw:30')
  await tick()
  assert.deepEqual(aborted, [34])
  assert.deepEqual(started, [35, 34, 10])

  // Cancel off-screen page 34 so it is not restarted when page 10 finishes
  sched.setPinned(34, false)
  sched.cancel(34)

  // Queue prefetch page 12 and viewport page 11; page 11 (tier 1) must run before page 12 (tier 2)
  sched.setPinned(12, true)
  sched.schedule(12, 2, makeJob(12), 'fw:30')
  sched.setPinned(11, true)
  sched.schedule(11, 1, makeJob(11), 'fw:30')

  resolvers.get(10)()
  await tick()
  assert.deepEqual(started, [35, 34, 10, 11])

  resolvers.get(11)()
  await tick()
  assert.deepEqual(started, [35, 34, 10, 11, 12])
  resolvers.get(12)()
  await tick()

  // 2. Bounded LRU eviction releases far unpinned canvases while protecting pinned/center pages
  const evicted = []
  sched.setPinned(35, false)
  sched.setPinned(10, false)
  sched.setPinned(11, false)
  sched.setPinned(12, false)
  sched.setCenter(20)
  for (const p of [1, 2, 19, 20, 21]) {
    sched.markRendered(p, () => evicted.push(p))
  }
  // maxRetained = 3: pages 1 and 2 (far from 20) must be evicted; 19, 20, 21 stay warm
  assert.deepEqual(evicted, [1, 2])
  assert.equal(sched.stats().retainedCount, 3)

  sched.dispose()
})
