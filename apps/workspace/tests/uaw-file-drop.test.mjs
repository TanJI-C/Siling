import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readUploadedAsset, saveUploadedAttachment } from '../agent-hub/workspace-fs.mjs'
import {
  extractDroppedFiles,
  formatFileSize,
  hasDraggedFiles,
  isFileDropHandled,
  markFileDropHandled,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_FILES_PER_BATCH,
  validateFilesForUpload,
} from '../workspace/agents/uaw-file-drop.mjs'

test('hasDraggedFiles detects OS file drags and ignores internal DOM/sidebar/text drags', () => {
  assert.equal(hasDraggedFiles(null), false)
  assert.equal(hasDraggedFiles({ types: [] }), false)
  assert.equal(hasDraggedFiles({ types: ['text/plain'] }), false)
  assert.equal(hasDraggedFiles({ types: ['text/plain', 'text/html', 'text/uri-list'] }), false)
  assert.equal(hasDraggedFiles({ types: ['Files'] }), true)
  assert.equal(hasDraggedFiles({ types: ['text/uri-list', 'Files'] }), true)
  assert.equal(hasDraggedFiles({ types: ['application/x-moz-file'] }), true)
  assert.equal(hasDraggedFiles({ types: [], items: [{ kind: 'string' }] }), false)
  assert.equal(hasDraggedFiles({ types: [], items: [{ kind: 'file' }] }), true)
  assert.equal(hasDraggedFiles({ types: [], files: [{ name: 'a.txt' }] }), true)
})

test('extractDroppedFiles filters directories via webkitGetAsEntry while keeping files', () => {
  const docFile = { name: 'notes.md', size: 120, type: 'text/markdown' }
  const imgFile = { name: 'shot.png', size: 512, type: 'image/png' }

  const mixedDt = {
    items: [
      {
        kind: 'file',
        webkitGetAsEntry: () => ({ isDirectory: true, isFile: false }),
        getAsFile: () => ({ name: 'folder', size: 0, type: '' }),
      },
      {
        kind: 'file',
        webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }),
        getAsFile: () => docFile,
      },
      {
        kind: 'string',
        getAsFile: () => null,
      },
      {
        kind: 'file',
        webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }),
        getAsFile: () => imgFile,
      },
    ],
    files: [docFile, imgFile],
  }

  const res = extractDroppedFiles(mixedDt)
  assert.equal(res.skippedDirectoryCount, 1)
  assert.deepEqual(res.files, [docFile, imgFile])

  // Directory-only drop must NOT fall back to dataTransfer.files and upload the directory stub
  const dirOnlyDt = {
    items: [
      {
        kind: 'file',
        webkitGetAsEntry: () => ({ isDirectory: true, isFile: false }),
        getAsFile: () => ({ name: 'my-dir', size: 0, type: '' }),
      },
    ],
    files: [{ name: 'my-dir', size: 0, type: '' }],
  }
  const dirOnly = extractDroppedFiles(dirOnlyDt)
  assert.equal(dirOnly.skippedDirectoryCount, 1)
  assert.deepEqual(dirOnly.files, [])

  // Fallback to dataTransfer.files when items is unavailable
  const fallbackDt = { files: [docFile] }
  const fallback = extractDroppedFiles(fallbackDt)
  assert.equal(fallback.skippedDirectoryCount, 0)
  assert.deepEqual(fallback.files, [docFile])
})

test('validateFilesForUpload enforces size, batch, total, and directory warnings cleanly', () => {
  const dirOnly = validateFilesForUpload([], { skippedDirectoryCount: 2 })
  assert.equal(dirOnly.accepted.length, 0)
  assert.match(dirOnly.warnings[0], /暂不支持直接拖入文件夹/)

  const oversized = { name: 'huge.zip', size: MAX_ATTACHMENT_BYTES + 1 }
  const ok1 = { name: 'a.py', size: 42 }
  const ok2 = { name: 'b.pdf', size: 2048 }
  const partial = validateFilesForUpload([oversized, ok1, ok2], { skippedDirectoryCount: 1 })
  assert.deepEqual(partial.accepted, [ok1, ok2])
  assert.equal(partial.warnings.length, 2)
  assert.match(partial.warnings[0], /已跳过 1 个文件夹/)
  assert.match(partial.warnings[1], /huge\.zip.*15 MB/)

  const batchFiles = Array.from({ length: MAX_FILES_PER_BATCH + 3 }, (_, i) => ({
    name: `f${i}.txt`,
    size: 10,
  }))
  const batchRes = validateFilesForUpload(batchFiles)
  assert.equal(batchRes.accepted.length, MAX_FILES_PER_BATCH)
  assert.match(batchRes.warnings[0], /单次最多添加 12 个附件/)

  const nearCapRes = validateFilesForUpload([ok1, ok2], { existingCount: MAX_ATTACHMENTS_PER_MESSAGE - 1 })
  assert.deepEqual(nearCapRes.accepted, [ok1])
  assert.match(nearCapRes.warnings[0], /最多支持 24 个附件/)

  const atCapRes = validateFilesForUpload([ok1], { existingCount: MAX_ATTACHMENTS_PER_MESSAGE })
  assert.equal(atCapRes.accepted.length, 0)
  assert.match(atCapRes.warnings[0], /最多支持 24 个附件/)
})

test('formatFileSize and markFileDropHandled/isFileDropHandled work across synthetic & native events', () => {
  assert.equal(formatFileSize(0), '0 B')
  assert.equal(formatFileSize(512), '512 B')
  assert.equal(formatFileSize(1536), '1.5 KB')
  assert.equal(formatFileSize(256 * 1024), '256 KB')
  assert.equal(formatFileSize(2.5 * 1024 * 1024), '2.5 MB')

  const nativeEvent = {}
  const childSynthetic = { nativeEvent }
  const parentSynthetic = { nativeEvent }
  assert.equal(isFileDropHandled(childSynthetic), false)
  markFileDropHandled(childSynthetic)
  assert.equal(isFileDropHandled(childSynthetic), true)
  assert.equal(isFileDropHandled(parentSynthetic), true)
})

test('saveUploadedAttachment cleanly decodes empty-MIME, parameterized-MIME, and 0-byte data URLs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-drop-upload-test-'))
  try {
    // 1. Code file where browser/WKWebView sets empty MIME -> `data:;base64,...`
    const pySource = 'print("hello from dragged python file")\n'
    const pySaved = await saveUploadedAttachment(dir, {
      name: 'demo.py',
      mimeType: 'application/octet-stream',
      dataBase64: `data:;base64,${Buffer.from(pySource, 'utf8').toString('base64')}`,
    })
    assert.equal(pySaved.isImage, false)
    assert.equal(pySaved.kind, 'file')
    assert.equal(pySaved.name, 'demo.py')
    assert.equal(pySaved.mimeType, 'text/x-python')
    assert.equal(await readFile(pySaved.path, 'utf8'), pySource)

    // 2. Parameterized MIME data URL -> `data:text/plain;charset=utf-8;base64,...`
    const mdSource = '# 拖拽附件测试\n正文内容\n'
    const mdSaved = await saveUploadedAttachment(dir, {
      name: 'spec.md',
      mimeType: 'text/markdown',
      dataBase64: `data:text/markdown;charset=utf-8;base64,${Buffer.from(mdSource, 'utf8').toString('base64')}`,
    })
    assert.equal(await readFile(mdSaved.path, 'utf8'), mdSource)
    const readBack = await readUploadedAsset(dir, mdSaved.id, mdSaved.name)
    assert.equal(readBack.buffer.toString('utf8'), mdSource)

    // 3. 0-byte empty file -> `data:` (as emitted by FileReader.readAsDataURL for empty files)
    const emptySaved = await saveUploadedAttachment(dir, {
      name: 'empty.txt',
      mimeType: 'text/plain',
      dataBase64: 'data:',
    })
    assert.equal(emptySaved.size, 0)
    assert.equal((await readFile(emptySaved.path)).length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
