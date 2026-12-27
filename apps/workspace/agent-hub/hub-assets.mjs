/**
 * AgentHub Local Image Assets, Inline Base64 Offloading, Attachments & Quote Hydration.
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { stripInjectedPromptEnvelopes } from './contract.mjs'
import { normalizeQuoteList, stripFormattedQuotesPrefix } from './quotes.mjs'
import {
  inferMimeTypeFromExt,
  resolveUploadedAssetMeta,
  saveUploadedAttachment,
} from './hub-shared.mjs'

const MAX_LOCAL_IMAGE_ASSETS = 200
const MAX_WORKSPACE_FILE_ASSETS = 200
const MAX_INLINE_IMAGE_MEM = 8
const INLINE_DATA_IMAGE_RE = /^data:(image\/(?:png|jpeg|jpg|gif|webp|bmp|avif));base64,([A-Za-z0-9+/=\s]+)$/i
const MIME_TO_IMAGE_EXT = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
})
const MAX_STORED_TURN_ATTACHMENTS = 200
const ALLOWED_LOCAL_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif'])

class _hubAssetMethods {
  _registerLocalImageAsset(filePath) {
    if (!filePath || typeof filePath !== 'string') return ''
    const resolvedPath = resolve(filePath)
    const ext = extname(resolvedPath).toLowerCase()
    if (!ALLOWED_LOCAL_IMAGE_EXTS.has(ext)) return ''
    const existingToken = this._localImageTokenByPath.get(resolvedPath)
    if (existingToken && this._localImageAssets.has(existingToken)) {
      return `api/uaw.asset?local=${encodeURIComponent(existingToken)}`
    }
    const token = randomBytes(16).toString('hex')
    const mimeType = inferMimeTypeFromExt(resolvedPath)
    this._localImageAssets.set(token, { path: resolvedPath, mimeType })
    this._localImageTokenByPath.set(resolvedPath, token)
    if (this._localImageAssets.size > MAX_LOCAL_IMAGE_ASSETS) {
      const oldestKey = this._localImageAssets.keys().next().value
      if (oldestKey) {
        const entry = this._localImageAssets.get(oldestKey)
        this._localImageAssets.delete(oldestKey)
        if (entry?.path && this._localImageTokenByPath.get(entry.path) === oldestKey) {
          this._localImageTokenByPath.delete(entry.path)
        }
      }
    }
    return `api/uaw.asset?local=${encodeURIComponent(token)}`
  }

  async readLocalImageAsset(token) {
    const clean = String(token || '').trim()
    if (!/^[a-f0-9]{32}$/.test(clean)) {
      throw new Error('无效的本地图片令牌')
    }
    const entry = this._localImageAssets.get(clean)
    if (!entry?.path) {
      throw new Error('本地图片令牌不存在或已过期')
    }
    const buffer = await readFile(entry.path)
    return { buffer, mimeType: entry.mimeType || inferMimeTypeFromExt(entry.path), path: entry.path }
  }

  _registerWorkspaceFileAsset({ filePath, mimeType = '', size = 0, target = null } = {}) {
    if (!filePath || typeof filePath !== 'string') return ''
    const isRemoteSsh = Boolean(target && target.kind === 'ssh')
    const resolvedPath = isRemoteSsh ? filePath : resolve(filePath)
    const targetKey = isRemoteSsh ? String(target.id || target.host || 'ssh') : 'local'
    const reverseKey = `${targetKey}:${resolvedPath}`
    const name = basename(resolvedPath) || 'file'
    const resolvedMime = (mimeType || inferMimeTypeFromExt(resolvedPath)).split(';')[0].trim().toLowerCase() || 'application/octet-stream'
    const existingToken = this._workspaceFileTokenByKey.get(reverseKey)
    if (existingToken && this._workspaceFileAssets.has(existingToken)) {
      const prev = this._workspaceFileAssets.get(existingToken)
      this._workspaceFileAssets.delete(existingToken)
      this._workspaceFileAssets.set(existingToken, {
        ...prev,
        mimeType: resolvedMime,
        size: typeof size === 'number' ? size : prev.size,
        target: isRemoteSsh ? target : null,
      })
      return `api/uaw.asset?file=${encodeURIComponent(existingToken)}&name=${encodeURIComponent(name)}`
    }
    const token = randomBytes(16).toString('hex')
    this._workspaceFileAssets.set(token, {
      path: resolvedPath,
      name,
      mimeType: resolvedMime,
      size: typeof size === 'number' ? size : 0,
      target: isRemoteSsh ? target : null,
    })
    this._workspaceFileTokenByKey.set(reverseKey, token)
    if (this._workspaceFileAssets.size > MAX_WORKSPACE_FILE_ASSETS) {
      const oldestKey = this._workspaceFileAssets.keys().next().value
      if (oldestKey) {
        const entry = this._workspaceFileAssets.get(oldestKey)
        this._workspaceFileAssets.delete(oldestKey)
        const oldTargetKey = entry?.target?.kind === 'ssh'
          ? String(entry.target.id || entry.target.host || 'ssh')
          : 'local'
        const oldReverse = entry?.path ? `${oldTargetKey}:${entry.path}` : ''
        if (oldReverse && this._workspaceFileTokenByKey.get(oldReverse) === oldestKey) {
          this._workspaceFileTokenByKey.delete(oldReverse)
        }
      }
    }
    return `api/uaw.asset?file=${encodeURIComponent(token)}&name=${encodeURIComponent(name)}`
  }

  resolveWorkspaceFileAsset(token) {
    const clean = String(token || '').trim()
    if (!/^[a-f0-9]{32}$/.test(clean)) {
      throw new Error('无效的文件预览令牌')
    }
    const entry = this._workspaceFileAssets.get(clean)
    if (!entry?.path) {
      throw new Error('文件预览令牌不存在或已过期')
    }
    // Refresh LRU order
    this._workspaceFileAssets.delete(clean)
    this._workspaceFileAssets.set(clean, entry)
    return entry
  }

  _offloadInlineImageAsset(dataUrl) {
    if (typeof dataUrl !== 'string' || dataUrl.length <= 8192) return ''
    const m = INLINE_DATA_IMAGE_RE.exec(dataUrl)
    if (!m) return ''
    const mimeType = m[1].toLowerCase()
    const ext = MIME_TO_IMAGE_EXT[mimeType] || 'png'
    const b64 = m[2].replace(/\s+/g, '')
    const hash = createHash('sha256').update(b64).digest('hex')
    const fileName = `${hash}.${ext}`

    if (!this._inlineAssetsWritten.has(fileName) && !this._inlineAssetsMem.has(fileName)) {
      try {
        const buffer = Buffer.from(b64, 'base64')
        this._inlineAssetsMem.set(fileName, { buffer, mimeType })
        while (this._inlineAssetsMem.size > MAX_INLINE_IMAGE_MEM) {
          const oldest = this._inlineAssetsMem.keys().next().value
          if (oldest === undefined) break
          this._inlineAssetsMem.delete(oldest)
        }
        const fp = join(this._inlineAssetDir, fileName)
        const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`
        void (async () => {
          try {
            await mkdir(this._inlineAssetDir, { recursive: true })
            await writeFile(tmp, buffer)
            await rename(tmp, fp)
            this._inlineAssetsWritten.add(fileName)
            // Release raw PNG buffer from Node RAM immediately once durable on SSD!
            this._inlineAssetsMem.delete(fileName)
          } catch {
            try { await unlink(tmp) } catch {}
          }
        })()
      } catch {
        return ''
      }
    }
    return `api/uaw.asset?inline=${encodeURIComponent(fileName)}`
  }

  async readInlineImageAsset(fileName) {
    const clean = String(fileName || '').trim().toLowerCase()
    if (!/^[a-f0-9]{64}\.(png|jpg|jpeg|gif|webp|bmp|avif)$/.test(clean)) {
      throw new Error('无效的内联图片引用')
    }
    const mem = this._inlineAssetsMem.get(clean)
    if (mem?.buffer) {
      return { buffer: mem.buffer, mimeType: mem.mimeType || inferMimeTypeFromExt(clean) }
    }
    const fp = join(this._inlineAssetDir, clean)
    const buffer = await readFile(fp)
    return { buffer, mimeType: inferMimeTypeFromExt(fp) }
  }

  _enrichAttachment(rawAtt) {
    if (!rawAtt || typeof rawAtt !== 'object') return null
    const att = { ...rawAtt }
    const pathStr = typeof att.path === 'string' ? att.path : ''
    const uploadedMeta = pathStr ? resolveUploadedAssetMeta(this.uploadDir, pathStr) : null
    if (uploadedMeta) {
      if (!att.id) att.id = uploadedMeta.id
      if (!att.name || att.name === 'image' || att.name === 'attachment') att.name = uploadedMeta.name
      if (!att.mimeType) att.mimeType = uploadedMeta.mimeType
      if (!att.assetUrl) att.assetUrl = uploadedMeta.assetUrl
      if (uploadedMeta.isImage) att.isImage = true
    }
    const isImage = Boolean(
      att.isImage ||
        att.kind === 'image' ||
        /^image\//i.test(String(att.mimeType || '')) ||
        /^data:image\//i.test(String(att.dataUrl || att.url || '')),
    )
    att.isImage = isImage
    att.kind = isImage ? 'image' : att.kind || 'file'
    if (!att.name && pathStr) {
      att.name = basename(pathStr)
    }
    // Offload bulky inline base64 images (>8KB) to immutable scoped assets so session JSON
    // shrinks by 50-100x (e.g. 30MB -> <400KB) while images stream lazily with HTTP caching.
    if (isImage) {
      const inlineCandidate =
        (typeof att.dataUrl === 'string' && att.dataUrl.startsWith('data:image/') ? att.dataUrl : '') ||
        (typeof att.url === 'string' && att.url.startsWith('data:image/') ? att.url : '')
      if (inlineCandidate && inlineCandidate.length > 8192) {
        const assetUrl = att.assetUrl || this._offloadInlineImageAsset(inlineCandidate)
        if (assetUrl) {
          att.assetUrl = assetUrl
          delete att.dataUrl
          if (typeof att.url === 'string' && att.url.startsWith('data:image/')) {
            delete att.url
          }
        }
      }
    }
    if (isImage && !att.assetUrl && !att.dataUrl && !att.url && pathStr) {
      const localUrl = this._registerLocalImageAsset(pathStr)
      if (localUrl) att.assetUrl = localUrl
    }
    return att
  }

  _normalizeAttachmentsForStore(attachments = []) {
    if (!Array.isArray(attachments) || attachments.length === 0) return []
    const out = []
    for (const raw of attachments.slice(0, 24)) {
      const att = this._enrichAttachment(raw)
      if (!att) continue
      const safeUrl =
        typeof att.url === 'string' && !att.url.startsWith('data:') ? att.url : ''
      const clean = {
        ...(att.id ? { id: String(att.id) } : {}),
        kind: att.kind || (att.isImage ? 'image' : 'file'),
        isImage: Boolean(att.isImage),
        name: String(att.name || (att.isImage ? 'image' : 'attachment')),
        ...(att.mimeType ? { mimeType: String(att.mimeType) } : {}),
        ...(typeof att.size === 'number' ? { size: att.size } : {}),
        ...(att.path ? { path: String(att.path) } : {}),
        ...(att.assetUrl ? { assetUrl: String(att.assetUrl) } : {}),
        ...(safeUrl ? { url: safeUrl } : {}),
      }
      out.push(clean)
    }
    return out
  }

  _mergeAttachmentLists(existingRaw = [], savedRaw = []) {
    const existing = (Array.isArray(existingRaw) ? existingRaw : [])
      .map((a) => this._enrichAttachment(a))
      .filter(Boolean)
    const saved = (Array.isArray(savedRaw) ? savedRaw : [])
      .map((a) => this._enrichAttachment(a))
      .filter(Boolean)
    if (!saved.length) return existing
    if (!existing.length) return saved

    const out = existing.map((a) => ({ ...a }))
    const usedExisting = new Set()

    const findMatchIndex = (savedAtt) => {
      // 1. Exact id, path, or assetUrl match
      for (let i = 0; i < out.length; i++) {
        if (usedExisting.has(i)) continue
        const cur = out[i]
        if (
          (savedAtt.id && cur.id && cur.id === savedAtt.id) ||
          (savedAtt.path && cur.path && cur.path === savedAtt.path) ||
          (savedAtt.assetUrl && cur.assetUrl && cur.assetUrl === savedAtt.assetUrl)
        ) {
          return i
        }
      }
      // 2. Same kind + exact name match
      for (let i = 0; i < out.length; i++) {
        if (usedExisting.has(i)) continue
        const cur = out[i]
        if (Boolean(cur.isImage) === Boolean(savedAtt.isImage) && savedAtt.name && cur.name === savedAtt.name) {
          return i
        }
      }
      // 3. Positional fallback for degraded/generic/inline-dataUrl image placeholders
      if (savedAtt.isImage) {
        for (let i = 0; i < out.length; i++) {
          if (usedExisting.has(i)) continue
          const cur = out[i]
          if (cur.isImage && (!cur.assetUrl || cur.dataUrl || cur.name === 'image' || !cur.path)) {
            return i
          }
        }
      }
      return -1
    }

    for (const savedAtt of saved) {
      const idx = findMatchIndex(savedAtt)
      if (idx >= 0) {
        usedExisting.add(idx)
        const cur = out[idx]
        const isImage = Boolean(cur.isImage || savedAtt.isImage || cur.kind === 'image' || savedAtt.kind === 'image')
        const nextAssetUrl = cur.assetUrl || savedAtt.assetUrl || ''
        const merged = {
          ...savedAtt,
          ...cur,
          id: cur.id || savedAtt.id || '',
          kind: isImage ? 'image' : cur.kind || savedAtt.kind || 'file',
          isImage,
          name: cur.name && cur.name !== 'image' ? cur.name : savedAtt.name || cur.name || '',
          mimeType: cur.mimeType || savedAtt.mimeType || '',
          ...(typeof cur.size === 'number'
            ? { size: cur.size }
            : typeof savedAtt.size === 'number'
              ? { size: savedAtt.size }
              : {}),
          ...(cur.path || savedAtt.path ? { path: cur.path || savedAtt.path } : {}),
          ...(nextAssetUrl ? { assetUrl: nextAssetUrl } : {}),
        }
        // Prefer durable lightweight assetUrl over heavy inline base64 data URLs
        if (merged.assetUrl && merged.dataUrl) delete merged.dataUrl
        if (merged.assetUrl && typeof merged.url === 'string' && merged.url.startsWith('data:')) {
          delete merged.url
        }
        out[idx] = merged
      } else {
        out.push(savedAtt)
      }
    }
    return out
  }

  _normalizeTextForAttachmentMatch(rawText = '') {
    return stripInjectedPromptEnvelopes(String(rawText ?? '')).trim()
  }

  _isCompatibleAttachmentText(itemText = '', recText = '') {
    const a = this._normalizeTextForAttachmentMatch(itemText)
    const b = this._normalizeTextForAttachmentMatch(recText)
    if (!b) return !a
    if (a === b) return true
    if (a && a.endsWith(b)) return true
    if (a && b.endsWith(a)) return true
    return false
  }

  _countUserMessages(turns = []) {
    let count = 0
    for (const turn of Array.isArray(turns) ? turns : []) {
      for (const it of Array.isArray(turn?.items) ? turn.items : []) {
        if (it?.type === 'user_message') count++
      }
    }
    return count
  }

  _decorateUserMessageItem(sessionKey, item) {
    if (!item || item.type !== 'user_message') return item
    const next = {
      ...item,
      ...(typeof item.text === 'string' ? { text: stripInjectedPromptEnvelopes(item.text) } : {}),
    }
    let atts = Array.isArray(next.attachments)
      ? next.attachments.map((att) => this._enrichAttachment(att)).filter(Boolean)
      : []
    const pendingList = this._pendingSentAttachments.get(sessionKey)
    if (Array.isArray(pendingList) && pendingList.length > 0) {
      const pending = pendingList.find(
        (rec) =>
          Array.isArray(rec.attachments) &&
          rec.attachments.length > 0 &&
          this._isCompatibleAttachmentText(next.text || '', rec.text || ''),
      )
      if (pending) {
        atts = this._mergeAttachmentLists(atts, pending.attachments)
      }
    }
    if (atts.length > 0 || Array.isArray(next.attachments)) {
      next.attachments = atts
    }

    let quotes = normalizeQuoteList(next.quotes)
    const pendingQuotes = this._pendingSentQuotes.get(sessionKey)
    if (quotes.length === 0 && Array.isArray(pendingQuotes) && pendingQuotes.length > 0) {
      const pendingQ = pendingQuotes.find((rec) =>
        this._isCompatibleQuoteRecord(next.text || '', rec),
      )
      if (pendingQ) {
        quotes = normalizeQuoteList(pendingQ.quotes)
        if (typeof next.text === 'string' && quotes.length > 0) {
          next.text = stripFormattedQuotesPrefix(next.text, quotes)
        }
      }
    }
    if (quotes.length > 0) {
      next.quotes = quotes
    }
    return next
  }

  _isCompatibleQuoteRecord(itemText = '', rec = null) {
    if (!rec || !Array.isArray(rec.quotes) || rec.quotes.length === 0) return false
    const normItem = this._normalizeTextForAttachmentMatch(itemText)
    const normVisible = this._normalizeTextForAttachmentMatch(rec.text || '')
    const normFormatted = this._normalizeTextForAttachmentMatch(rec.formattedText || '')
    if (normFormatted && (normItem === normFormatted || normItem.endsWith(normFormatted))) return true
    if (normVisible) {
      if (normItem === normVisible || normItem.endsWith(normVisible)) return true
      const stripped = this._normalizeTextForAttachmentMatch(stripFormattedQuotesPrefix(itemText, rec.quotes))
      if (stripped === normVisible || stripped.endsWith(normVisible)) return true
    } else if (!normItem) {
      return true
    } else if (normFormatted && normItem === normFormatted) {
      return true
    }
    return false
  }

  _hydrateTurnQuotes(sessionKey, turns = [], { includePending = false } = {}) {
    if (!Array.isArray(turns) || turns.length === 0) return []
    const meta = this.store.getSessionMeta(sessionKey) || {}
    const storedRecords = Array.isArray(meta.turnQuotes) ? meta.turnQuotes : []
    const pendingRecords =
      includePending && Array.isArray(this._pendingSentQuotes.get(sessionKey))
        ? this._pendingSentQuotes.get(sessionKey)
        : []
    const records = [...storedRecords, ...pendingRecords].filter(
      (r) => r && typeof r === 'object' && Array.isArray(r.quotes) && r.quotes.length > 0,
    )
    if (records.length === 0) return turns

    const userEntries = []
    for (let turnIdx = 0; turnIdx < turns.length; turnIdx++) {
      const turn = turns[turnIdx]
      for (let itemIdx = 0; itemIdx < (turn.items || []).length; itemIdx++) {
        const item = turn.items[itemIdx]
        if (item?.type === 'user_message') {
          userEntries.push({
            key: `${turnIdx}:${itemIdx}`,
            turnIdx,
            itemIdx,
            userMsgIndex: userEntries.length,
            turn,
            item,
          })
        }
      }
    }
    if (userEntries.length === 0) return turns

    const matchedUserKeys = new Set()
    const matchedRecIndices = new Set()

    const applyRecordToEntry = (recIdx, entry) => {
      const rec = records[recIdx]
      matchedRecIndices.add(recIdx)
      matchedUserKeys.add(entry.key)
      const existing = normalizeQuoteList(entry.item.quotes)
      if (existing.length > 0) return
      const hydratedQuotes = normalizeQuoteList(rec.quotes)
      if (hydratedQuotes.length === 0) return
      entry.item.quotes = hydratedQuotes
      if (typeof entry.item.text === 'string') {
        const stripped = stripFormattedQuotesPrefix(entry.item.text, hydratedQuotes)
        entry.item.text = stripped
      }
    }

    // Pass 1: exact turnId match
    for (let ri = 0; ri < records.length; ri++) {
      const rec = records[ri]
      if (!rec.turnId) continue
      const entry = userEntries.find((e) => !matchedUserKeys.has(e.key) && e.turn.id === rec.turnId)
      if (entry) applyRecordToEntry(ri, entry)
    }

    // Pass 2: exact userMsgIndex + compatible text
    for (let ri = 0; ri < records.length; ri++) {
      if (matchedRecIndices.has(ri)) continue
      const rec = records[ri]
      if (typeof rec.userMsgIndex !== 'number') continue
      const entry = userEntries[rec.userMsgIndex]
      if (
        entry &&
        !matchedUserKeys.has(entry.key) &&
        this._isCompatibleQuoteRecord(entry.item.text || '', rec)
      ) {
        applyRecordToEntry(ri, entry)
      }
    }

    // Pass 3: nearest unmatched user_message with compatible text
    for (let ri = 0; ri < records.length; ri++) {
      if (matchedRecIndices.has(ri)) continue
      const rec = records[ri]
      const targetIdx = typeof rec.userMsgIndex === 'number' ? rec.userMsgIndex : ri
      let best = null
      let bestDist = Infinity
      for (const entry of userEntries) {
        if (matchedUserKeys.has(entry.key)) continue
        if (!this._isCompatibleQuoteRecord(entry.item.text || '', rec)) continue
        const dist = Math.abs(entry.userMsgIndex - targetIdx)
        if (dist < bestDist) {
          best = entry
          bestDist = dist
        }
      }
      if (best) applyRecordToEntry(ri, best)
    }

    return turns
  }

  async _recordTurnQuotes(sessionKey, record) {
    if (!record || !Array.isArray(record.quotes) || record.quotes.length === 0) return
    await this.store.load()
    const meta = this.store.getSessionMeta(sessionKey) || {}
    const existing = Array.isArray(meta.turnQuotes) ? meta.turnQuotes : []
    const next = [...existing, record].slice(-MAX_STORED_TURN_ATTACHMENTS)
    await this.store.patchSessionMeta(sessionKey, { turnQuotes: next })
  }

  _hydrateTurnAttachments(sessionKey, turns = [], { includePending = false } = {}) {
    if (!Array.isArray(turns) || turns.length === 0) return []
    const clonedTurns = turns.map((turn) => ({
      ...turn,
      items: Array.isArray(turn?.items)
        ? turn.items.map((it) =>
            it?.type === 'user_message'
              ? {
                  ...it,
                  ...(Array.isArray(it.attachments)
                    ? { attachments: it.attachments.map((att) => this._enrichAttachment(att)).filter(Boolean) }
                    : {}),
                }
              : it,
          )
        : [],
    }))

    const meta = this.store.getSessionMeta(sessionKey) || {}
    const storedRecords = Array.isArray(meta.turnAttachments) ? meta.turnAttachments : []
    const pendingRecords =
      includePending && Array.isArray(this._pendingSentAttachments.get(sessionKey))
        ? this._pendingSentAttachments.get(sessionKey)
        : []
    const records = [...storedRecords, ...pendingRecords].filter(
      (r) => r && typeof r === 'object' && Array.isArray(r.attachments) && r.attachments.length > 0,
    )
    if (records.length === 0) return clonedTurns

    const userEntries = []
    for (let turnIdx = 0; turnIdx < clonedTurns.length; turnIdx++) {
      const turn = clonedTurns[turnIdx]
      for (let itemIdx = 0; itemIdx < turn.items.length; itemIdx++) {
        const item = turn.items[itemIdx]
        if (item?.type === 'user_message') {
          userEntries.push({
            key: `${turnIdx}:${itemIdx}`,
            turnIdx,
            itemIdx,
            userMsgIndex: userEntries.length,
            turn,
            item,
          })
        }
      }
    }

    const matchedUserKeys = new Set()
    const matchedRecIndices = new Set()

    const applyRecordToEntry = (recIdx, entry) => {
      const rec = records[recIdx]
      matchedRecIndices.add(recIdx)
      matchedUserKeys.add(entry.key)
      entry.item.attachments = this._mergeAttachmentLists(entry.item.attachments, rec.attachments)
    }

    // Pass 1: Exact turnId match
    for (let ri = 0; ri < records.length; ri++) {
      const rec = records[ri]
      if (!rec.turnId) continue
      const entry = userEntries.find((e) => !matchedUserKeys.has(e.key) && e.turn.id === rec.turnId)
      if (entry) applyRecordToEntry(ri, entry)
    }

    // Pass 2: Exact userMsgIndex + compatible text
    for (let ri = 0; ri < records.length; ri++) {
      if (matchedRecIndices.has(ri)) continue
      const rec = records[ri]
      if (typeof rec.userMsgIndex !== 'number') continue
      const entry = userEntries[rec.userMsgIndex]
      if (
        entry &&
        !matchedUserKeys.has(entry.key) &&
        this._isCompatibleAttachmentText(entry.item.text || '', rec.text || '')
      ) {
        applyRecordToEntry(ri, entry)
      }
    }

    // Pass 3: Nearest unmatched user_message with compatible non-empty text
    for (let ri = 0; ri < records.length; ri++) {
      if (matchedRecIndices.has(ri)) continue
      const rec = records[ri]
      if (!this._normalizeTextForAttachmentMatch(rec.text || '')) continue
      const targetIdx = typeof rec.userMsgIndex === 'number' ? rec.userMsgIndex : ri
      let best = null
      let bestDist = Infinity
      for (const entry of userEntries) {
        if (matchedUserKeys.has(entry.key)) continue
        if (!this._isCompatibleAttachmentText(entry.item.text || '', rec.text || '')) continue
        const dist = Math.abs(entry.userMsgIndex - targetIdx)
        if (dist < bestDist) {
          best = entry
          bestDist = dist
        }
      }
      if (best) applyRecordToEntry(ri, best)
    }

    // Pass 4: Image-only messages (empty text) — match empty user_message or prepend to a user-less turn
    for (let ri = 0; ri < records.length; ri++) {
      if (matchedRecIndices.has(ri)) continue
      const rec = records[ri]
      if (this._normalizeTextForAttachmentMatch(rec.text || '')) continue
      const targetUserIdx = typeof rec.userMsgIndex === 'number' ? rec.userMsgIndex : ri
      const emptyEntry = userEntries.find(
        (e) =>
          !matchedUserKeys.has(e.key) &&
          !this._normalizeTextForAttachmentMatch(e.item.text || '') &&
          Math.abs(e.userMsgIndex - targetUserIdx) <= 1,
      )
      if (emptyEntry) {
        applyRecordToEntry(ri, emptyEntry)
        continue
      }
      const turnIdx = typeof rec.turnIndex === 'number' ? rec.turnIndex : targetUserIdx
      const turn = clonedTurns[turnIdx]
      if (turn && !turn.items.some((it) => it?.type === 'user_message')) {
        matchedRecIndices.add(ri)
        turn.items.unshift({
          id: rec.itemId || `hydrated-u-${turnIdx}-${ri}`,
          type: 'user_message',
          text: '',
          attachments: this._mergeAttachmentLists([], rec.attachments),
          createdAt: rec.createdAt || turn.startedAt || null,
        })
      }
    }

    return clonedTurns
  }

  async _recordTurnAttachments(sessionKey, record) {
    if (!record || !Array.isArray(record.attachments) || record.attachments.length === 0) return
    await this.store.load()
    const meta = this.store.getSessionMeta(sessionKey) || {}
    const existing = Array.isArray(meta.turnAttachments) ? meta.turnAttachments : []
    const next = [...existing, record].slice(-MAX_STORED_TURN_ATTACHMENTS)
    await this.store.patchSessionMeta(sessionKey, { turnAttachments: next })
  }

  async saveUpload(payload) {
    return saveUploadedAttachment(this.uploadDir, payload)
  }

}

export const hubAssetMethods = Object.fromEntries(
  Object.getOwnPropertyNames(_hubAssetMethods.prototype)
    .filter((k) => k !== 'constructor')
    .map((k) => [k, _hubAssetMethods.prototype[k]]),
)
