import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgentHub } from '../agent-hub/hub.mjs'
import { apply as registerUawPlugin } from '../agent-hub/index.mjs'
import {
  classifyPreviewKind,
  openInExternalApp,
  parseByteRange,
  readFilePreview,
} from '../agent-hub/workspace-fs.mjs'
import {
  isSafeDefaultOpenPath,
  isSvgPreview,
  resolveCodeFileBadge,
  resolvePreviewKind,
} from '../workspace/agents/uaw-inspector-helpers.mjs'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

test('classifyPreviewKind and inspector helpers classify common media, pdf, archive, and text formats', () => {
  for (const ext of ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.ico', '.svg', '.heic', '.tif', '.tiff']) {
    assert.equal(classifyPreviewKind(`/tmp/sample${ext}`), 'image', `expected image for ${ext}`)
  }
  assert.equal(classifyPreviewKind('/tmp/paper.PDF'), 'pdf')
  for (const ext of ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac']) {
    assert.equal(classifyPreviewKind(`/tmp/audio${ext}`), 'audio', `expected audio for ${ext}`)
  }
  for (const ext of ['.mp4', '.m4v', '.mov', '.webm', '.ogv']) {
    assert.equal(classifyPreviewKind(`/tmp/clip${ext}`), 'video', `expected video for ${ext}`)
  }
  for (const ext of ['.zip', '.tar', '.gz', '.docx', '.xlsx', '.pptx', '.pt', '.bin', '.wasm']) {
    assert.equal(classifyPreviewKind(`/tmp/blob${ext}`), 'binary', `expected binary for ${ext}`)
  }
  assert.equal(classifyPreviewKind('/tmp/app.js'), null)
  assert.equal(classifyPreviewKind('/tmp/README.md'), null)

  assert.equal(resolvePreviewKind({ previewKind: 'pdf', binary: true }), 'pdf')
  assert.equal(resolvePreviewKind({ name: 'arch.png', binary: true }), 'image')
  assert.equal(resolvePreviewKind({ name: 'notes.md', binary: false }), 'text')
  assert.equal(resolvePreviewKind({ name: 'unknown.dat', binary: true }), 'binary')
  assert.equal(isSvgPreview({ name: 'diagram.svg' }), true)
  assert.equal(isSvgPreview({ name: 'photo.png' }), false)

  assert.deepEqual(resolveCodeFileBadge('arch.png'), { tag: 'img', tone: 'img' })
  assert.deepEqual(resolveCodeFileBadge('vector.svg'), { tag: 'img', tone: 'img' })
  assert.deepEqual(resolveCodeFileBadge('paper.pdf'), { tag: 'pdf', tone: 'pdf' })
  assert.deepEqual(resolveCodeFileBadge('tone.wav'), { tag: 'aud', tone: 'audio' })
  assert.deepEqual(resolveCodeFileBadge('demo.mp4'), { tag: 'vid', tone: 'video' })
  assert.deepEqual(resolveCodeFileBadge('bundle.zip'), { tag: 'zip', tone: 'archive' })
  assert.deepEqual(resolveCodeFileBadge('report.docx'), { tag: 'doc', tone: 'md' })
  assert.deepEqual(resolveCodeFileBadge('table.xlsx'), { tag: 'xls', tone: 'sh' })
  assert.deepEqual(resolveCodeFileBadge('slides.pptx'), { tag: 'ppt', tone: 'html' })

  assert.equal(isSafeDefaultOpenPath('/tmp/arch.png'), true)
  assert.equal(isSafeDefaultOpenPath('/tmp/paper.pdf'), true)
  assert.equal(isSafeDefaultOpenPath('/tmp/bundle.zip'), true)
  assert.equal(isSafeDefaultOpenPath('/tmp/run.sh'), false)
  assert.equal(isSafeDefaultOpenPath('/tmp/App.app'), false)
  assert.equal(isSafeDefaultOpenPath('/tmp/model.bin'), false)
})

test('parseByteRange handles valid, open-ended, suffix, and invalid ranges', () => {
  assert.equal(parseByteRange('', 100), null)
  assert.deepEqual(parseByteRange('bytes=0-9', 100), { start: 0, end: 9 })
  assert.deepEqual(parseByteRange('bytes=50-', 100), { start: 50, end: 99 })
  assert.deepEqual(parseByteRange('bytes=90-999', 100), { start: 90, end: 99 })
  assert.deepEqual(parseByteRange('bytes=-10', 100), { start: 90, end: 99 })
  assert.equal(parseByteRange('bytes=100-110', 100), 'invalid')
  assert.equal(parseByteRange('bytes=20-10', 100), 'invalid')
  assert.equal(parseByteRange('bytes=-', 100), 'invalid')
  assert.equal(parseByteRange('items=0-5', 100), 'invalid')
})

test('readFilePreview returns structured kinds for png, svg, pdf, audio, video, binary, and text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-preview-kinds-'))
  try {
    await writeFile(join(dir, 'shot.png'), TINY_PNG)
    await writeFile(join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>')
    await writeFile(join(dir, 'doc.pdf'), Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'))
    await writeFile(join(dir, 'beep.wav'), Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0]))
    await writeFile(join(dir, 'clip.mp4'), Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]))
    await writeFile(join(dir, 'blob.dat'), Buffer.from([1, 2, 0, 3, 4]))
    await writeFile(join(dir, 'hello.txt'), 'line 1\nline 2\n')

    const png = await readFilePreview({ filePath: 'shot.png', cwd: dir })
    assert.equal(png.previewKind, 'image')
    assert.equal(png.mimeType, 'image/png')
    assert.equal(png.binary, true)
    assert.equal(png.content, '')
    assert.equal(png.size, TINY_PNG.length)

    const svg = await readFilePreview({ filePath: 'icon.svg', cwd: dir })
    assert.equal(svg.previewKind, 'image')
    assert.equal(svg.isSvg, true)
    assert.equal(svg.mimeType, 'image/svg+xml')
    assert.equal(svg.binary, false)
    assert.match(svg.content, /<svg/)

    const pdf = await readFilePreview({ filePath: 'doc.pdf', cwd: dir })
    assert.equal(pdf.previewKind, 'pdf')
    assert.equal(pdf.mimeType, 'application/pdf')
    assert.equal(pdf.binary, true)

    const wav = await readFilePreview({ filePath: 'beep.wav', cwd: dir })
    assert.equal(wav.previewKind, 'audio')
    assert.equal(wav.mimeType, 'audio/wav')
    assert.equal(wav.binary, true)

    const mp4 = await readFilePreview({ filePath: 'clip.mp4', cwd: dir })
    assert.equal(mp4.previewKind, 'video')
    assert.equal(mp4.mimeType, 'video/mp4')
    assert.equal(mp4.binary, true)

    const dat = await readFilePreview({ filePath: 'blob.dat', cwd: dir })
    assert.equal(dat.previewKind, 'binary')
    assert.equal(dat.binary, true)

    const txt = await readFilePreview({ filePath: 'hello.txt', cwd: dir })
    assert.equal(txt.previewKind, 'text')
    assert.equal(txt.binary, false)
    assert.equal(txt.content, 'line 1\nline 2\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hub.previewFile and /api/uaw.asset stream scoped files with Range, HEAD, ETag, download, and SVG sandbox CSP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-asset-route-'))
  const dataDir = join(dir, 'hub-data')
  const filesDir = join(dir, 'workspace')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(filesDir, { recursive: true })
  const pngPath = join(filesDir, 'arch.png')
  const svgPath = join(filesDir, 'plot.svg')
  const pdfPath = join(filesDir, 'paper.pdf')
  const shPath = join(filesDir, 'danger.sh')
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n')
  await writeFile(pngPath, TINY_PNG)
  await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  await writeFile(pdfPath, pdfBytes)
  await writeFile(shPath, '#!/bin/sh\necho hi\n')
  await chmod(shPath, 0o755)

  const routes = new Map()
  const cleanups = []
  const mockCtx = {
    connection: {
      fetch: {
        register(spec) {
          routes.set(spec.path, spec)
          return () => routes.delete(spec.path)
        },
      },
    },
    effect(fn) {
      const dispose = fn?.()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
    provide() {},
    get() { return null },
    on() {},
  }
  const origHome = process.env.DSH_HOME
  process.env.DSH_HOME = dataDir
  let hubInstance = null
  try {
    // Capture the AgentHub instance via `provide`
    mockCtx.provide = (name, value) => {
      if (name === 'agentHub') hubInstance = value
    }
    await registerUawPlugin(mockCtx)
    assert.ok(hubInstance, 'agentHub should be provided')
    const assetRoute = routes.get('/api/uaw.asset')
    assert.ok(assetRoute.methods.includes('GET'))
    assert.ok(assetRoute.methods.includes('HEAD'))

    // PNG preview -> GET + HEAD + ETag 304 + Range 206 + invalid 416 + download
    const pngPreview = await hubInstance.previewFile({ filePath: pngPath, cwd: filesDir })
    assert.equal(pngPreview.previewKind, 'image')
    assert.match(pngPreview.assetUrl, /^api\/uaw\.asset\?file=[a-f0-9]{32}&name=arch\.png$/)
    assert.equal(pngPreview.downloadUrl, `${pngPreview.assetUrl}&download=1`)

    const fullRes = await assetRoute.fetch(new Request(`http://127.0.0.1/${pngPreview.assetUrl}`))
    assert.equal(fullRes.status, 200)
    assert.equal(fullRes.headers.get('content-type'), 'image/png')
    assert.equal(fullRes.headers.get('accept-ranges'), 'bytes')
    assert.equal(fullRes.headers.get('x-content-type-options'), 'nosniff')
    const etag = fullRes.headers.get('etag')
    assert.ok(etag)
    assert.deepEqual(Buffer.from(await fullRes.arrayBuffer()), TINY_PNG)

    const notModRes = await assetRoute.fetch(
      new Request(`http://127.0.0.1/${pngPreview.assetUrl}`, { headers: { 'If-None-Match': etag } }),
    )
    assert.equal(notModRes.status, 304)

    const headRes = await assetRoute.fetch(
      new Request(`http://127.0.0.1/${pngPreview.assetUrl}`, { method: 'HEAD' }),
    )
    assert.equal(headRes.status, 200)
    assert.equal(Number(headRes.headers.get('content-length')), TINY_PNG.length)

    const rangeRes = await assetRoute.fetch(
      new Request(`http://127.0.0.1/${pngPreview.assetUrl}`, { headers: { Range: 'bytes=0-7' } }),
    )
    assert.equal(rangeRes.status, 206)
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-7/${TINY_PNG.length}`)
    assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), TINY_PNG.subarray(0, 8))

    const badRangeRes = await assetRoute.fetch(
      new Request(`http://127.0.0.1/${pngPreview.assetUrl}`, { headers: { Range: 'bytes=9999-10000' } }),
    )
    assert.equal(badRangeRes.status, 416)

    const dlRes = await assetRoute.fetch(new Request(`http://127.0.0.1/${pngPreview.downloadUrl}`))
    assert.equal(dlRes.status, 200)
    assert.match(dlRes.headers.get('content-disposition') || '', /^attachment;/)

    // SVG preview -> sandboxed CSP header prevents inline script execution
    const svgPreview = await hubInstance.previewFile({ filePath: svgPath, cwd: filesDir })
    assert.equal(svgPreview.previewKind, 'image')
    assert.equal(svgPreview.isSvg, true)
    assert.equal(svgPreview.binary, false)
    assert.match(svgPreview.content, /<script>/)
    const svgRes = await assetRoute.fetch(new Request(`http://127.0.0.1/${svgPreview.assetUrl}`))
    assert.equal(svgRes.status, 200)
    assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml')
    assert.match(svgRes.headers.get('content-security-policy') || '', /sandbox/)
    assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff')

    // Invalid token rejected
    const badRes = await assetRoute.fetch(new Request('http://127.0.0.1/api/uaw.asset?file=deadbeef'))
    assert.equal(badRes.status, 404)

    // PDF preview
    const pdfPreview = await hubInstance.previewFile({ filePath: pdfPath, cwd: filesDir })
    assert.equal(pdfPreview.previewKind, 'pdf')
    const pdfRes = await assetRoute.fetch(new Request(`http://127.0.0.1/${pdfPreview.assetUrl}`))
    assert.equal(pdfRes.status, 200)
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf')
    assert.deepEqual(Buffer.from(await pdfRes.arrayBuffer()), pdfBytes)

    // Safety: openInExternalApp app:'default' refuses executable scripts
    await assert.rejects(
      () => openInExternalApp({ filePath: shPath, app: 'default' }),
      /安全考虑|不支持/,
    )
    await assert.rejects(
      () => openInExternalApp({ filePath: filesDir, app: 'default' }),
      /安全考虑|不支持/,
    )
  } finally {
    if (origHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = origHome
    for (const dispose of cleanups) await dispose()
    await hubInstance?.dispose?.()
    await rm(dir, { recursive: true, force: true })
  }
})
