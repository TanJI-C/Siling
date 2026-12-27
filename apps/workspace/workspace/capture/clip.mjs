import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import {
  ingestLocalFileRefs,
  ingestUploadedFiles,
  mimeTypeForExt,
  parseLocalPathReferences,
} from './clip-files.mjs'
import { detectMarkdownFeatures, extractClipContent } from './clip-markdown.mjs'
import {
  DEFAULT_AUTO_BUCKET_CONFIG,
  computeBucketPlan,
  listBucketModelSources,
  matchBucketByRules,
  redactAutoBucketConfig,
  resolveOpenAiEnv,
  sanitizeAutoBucketConfig,
  sanitizeBucketMeta,
  testAutoBucketConnection,
} from './clip-bucketing.mjs'
import { notesCli } from '../notes/notes.mjs'
import { getDefaultPromptText } from '../library/prompts.mjs'

export const CLIP_TARGETS = ['auto', 'notes', 'journal', 'research-notes']
export const CLIP_GROUPS = ['专题笔记', '每日日志', '外部资料']
export const RESEARCH_NOTE_TYPES = ['discussion', 'idea', 'knowledge', 'synthesis', 'paper']

export const DEFAULT_CLIP_CONFIG = {
  enabled: true,
  defaultTarget: 'notes',
  defaultGroup: '专题笔记',
  agentEnabled: true,
  autoClearAfterSave: false,
  preserveSourceMeta: true,
  autoBucket: {
    ...DEFAULT_AUTO_BUCKET_CONFIG,
    openai: { ...DEFAULT_AUTO_BUCKET_CONFIG.openai },
    rules: [],
  },
}

const MAX_BASKETS = 30
const MAX_ITEMS_PER_BASKET = 60
const MAX_CLIP_CHARS = 120_000
const MAX_UNDO_HISTORY = 8
const CLIP_SESSION_RE = /^siling-clip-[a-f0-9-]{36}$/
const dateFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
const timeFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

function nowIso() {
  return new Date().toISOString()
}

function todayStr() {
  return dateFmt.format(new Date())
}

function formatLocalTime(iso) {
  const d = iso ? new Date(iso) : new Date()
  if (Number.isNaN(d.getTime())) return ''
  return timeFmt.format(d)
}

function cleanBasketKeywords(input) {
  let raw = []
  if (Array.isArray(input)) raw = input
  else if (typeof input === 'string') raw = input.split(/[,，、;；\n]+/)
  const seen = new Set()
  const out = []
  for (const x of raw) {
    const s = String(x || '').trim().slice(0, 48)
    if (!s) continue
    const k = s.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(s)
    if (out.length >= 24) break
  }
  return out
}

function sanitizeConfig(raw, prev = null) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const base = prev && typeof prev === 'object' ? prev : DEFAULT_CLIP_CONFIG
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : Boolean(base.enabled),
    defaultTarget: CLIP_TARGETS.includes(src.defaultTarget)
      ? src.defaultTarget
      : CLIP_TARGETS.includes(base.defaultTarget)
        ? base.defaultTarget
        : DEFAULT_CLIP_CONFIG.defaultTarget,
    defaultGroup: CLIP_GROUPS.includes(src.defaultGroup)
      ? src.defaultGroup
      : CLIP_GROUPS.includes(base.defaultGroup)
        ? base.defaultGroup
        : DEFAULT_CLIP_CONFIG.defaultGroup,
    agentEnabled: typeof src.agentEnabled === 'boolean' ? src.agentEnabled : Boolean(base.agentEnabled),
    autoClearAfterSave:
      typeof src.autoClearAfterSave === 'boolean' ? src.autoClearAfterSave : Boolean(base.autoClearAfterSave),
    preserveSourceMeta:
      typeof src.preserveSourceMeta === 'boolean' ? src.preserveSourceMeta : Boolean(base.preserveSourceMeta),
    autoBucket: sanitizeAutoBucketConfig(src.autoBucket, base.autoBucket),
  }
}

function createEmptyBasket(config) {
  const ts = nowIso()
  return {
    id: 'clip-basket-' + randomUUID(),
    title: '',
    description: '',
    keywords: [],
    status: 'active',
    createdAt: ts,
    updatedAt: ts,
    target: config.defaultTarget,
    group: config.defaultGroup,
    chatSessionId: 'siling-clip-' + randomUUID(),
    items: [],
    proposal: null,
    savedLinks: [],
  }
}

async function atomicWriteJson(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true })
  const tmp = filePath + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, filePath)
  } catch (e) {
    await unlink(tmp).catch(() => {})
    throw e
  }
}

async function readJsonOrNull(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw)
  } catch (e) {
    if (e?.code === 'ENOENT') return null
    throw e
  }
}

export class ClipStore {
  constructor(root, options = {}) {
    this.root = root
    this.dir = options.storageDir || join(root, 'data/runtime/clips')
    this.attachmentsDir = join(this.dir, 'attachments')
    this.configFile = join(this.dir, 'config.json')
    this.stateFile = join(this.dir, 'baskets.json')
    this.loaded = false
    this.config = {
      ...DEFAULT_CLIP_CONFIG,
      autoBucket: {
        ...DEFAULT_AUTO_BUCKET_CONFIG,
        openai: { ...DEFAULT_AUTO_BUCKET_CONFIG.openai },
        rules: [],
      },
    }
    this._envInfo = null
    this._undoHistory = []
    this._pendingAutoBucket = new Set()
    this._autoBucketStatuses = new Map()
    this._lastAutoBucket = null
    this.revision = 0
    this.activeBasketId = ''
    this.baskets = []
    this._loadPromise = null
    this._queue = Promise.resolve()
  }

  _serialize(fn) {
    const next = this._queue.then(fn, fn)
    this._queue = next.catch(() => {})
    return next
  }

  async ensureLoaded() {
    if (this.loaded) return
    if (!this._loadPromise) {
      this._loadPromise = (async () => {
        const [cfg, state] = await Promise.all([
          readJsonOrNull(this.configFile).catch(() => null),
          readJsonOrNull(this.stateFile).catch(() => null),
        ])
        this.config = sanitizeConfig(cfg)
        this._envInfo = await resolveOpenAiEnv(this.root, this.config.autoBucket?.openai || {}).catch(() => null)
        if (state && Array.isArray(state.baskets) && state.baskets.length > 0) {
          this.baskets = state.baskets.slice(0, MAX_BASKETS).map((b) => ({
            ...b,
            description: typeof b.description === 'string' ? b.description : '',
            keywords: Array.isArray(b.keywords) ? b.keywords : [],
          }))
          this.activeBasketId =
            this.baskets.some((b) => b.id === state.activeBasketId) ? state.activeBasketId : this.baskets[0].id
          this.revision = Number.isSafeInteger(state.revision) ? state.revision : 1
        } else {
          const fresh = createEmptyBasket(this.config)
          this.baskets = [fresh]
          this.activeBasketId = fresh.id
          this.revision = 1
        }
        this.loaded = true
      })().catch((err) => {
        this._loadPromise = null
        throw err
      })
    }
    return this._loadPromise
  }

  trackPendingAutoBucket(promise) {
    const p = Promise.resolve(promise).finally(() => {
      this._pendingAutoBucket.delete(p)
    })
    this._pendingAutoBucket.add(p)
    return p
  }

  async flushPendingAutoBucket() {
    while (this._pendingAutoBucket.size > 0) {
      await Promise.allSettled([...this._pendingAutoBucket])
    }
  }

  setAutoBucketStatus(itemId, patch = {}) {
    const id = String(itemId || '').trim()
    if (!id) return null
    const entry = {
      itemId: id,
      state: ['pending', 'moved', 'kept', 'error'].includes(patch.state) ? patch.state : 'kept',
      fromBasketId: String(patch.fromBasketId || ''),
      toBasketId: String(patch.toBasketId || ''),
      toBasketTitle: String(patch.toBasketTitle || ''),
      basketCount: Number.isFinite(Number(patch.basketCount)) ? Number(patch.basketCount) : 0,
      method: String(patch.method || ''),
      confidence: typeof patch.confidence === 'number' ? patch.confidence : null,
      reason: String(patch.reason || ''),
      source: String(patch.source || ''),
      model: String(patch.model || ''),
      error: String(patch.error || ''),
      undoId: String(patch.undoId || ''),
      updatedAt: nowIso(),
    }
    this._autoBucketStatuses.set(id, entry)
    while (this._autoBucketStatuses.size > 30) {
      const oldest = this._autoBucketStatuses.keys().next().value
      if (!oldest) break
      this._autoBucketStatuses.delete(oldest)
    }
    this._lastAutoBucket = entry
    return entry
  }

  getAutoBucketStatus(itemId = '') {
    const id = String(itemId || '').trim()
    if (id && this._autoBucketStatuses.has(id)) return this._autoBucketStatuses.get(id)
    return null
  }

  redactedConfig() {
    return {
      ...this.config,
      autoBucket: redactAutoBucketConfig(this.config.autoBucket, this._envInfo),
    }
  }

  _pushUndo(record) {
    if (!record || !Array.isArray(record.moves) || !record.moves.length) return ''
    const undoId = 'clip-undo-' + randomUUID().slice(0, 10)
    const entry = {
      id: undoId,
      createdAt: nowIso(),
      summary: record.summary || `已移动 ${record.moves.length} 条片段`,
      moves: record.moves,
      createdBasketIds: Array.isArray(record.createdBasketIds) ? record.createdBasketIds : [],
    }
    this._undoHistory.unshift(entry)
    if (this._undoHistory.length > MAX_UNDO_HISTORY) {
      this._undoHistory.length = MAX_UNDO_HISTORY
    }
    return undoId
  }

  async _moveAttachmentFile(item, destBasketId) {
    if (!item?.attachment?.storedPath || typeof item.attachment.storedPath !== 'string') return
    const resolvedStored = resolve(item.attachment.storedPath)
    const resolvedBase = resolve(this.attachmentsDir)
    if (!resolvedStored.startsWith(resolvedBase + '/')) return
    const destDir = join(this.attachmentsDir, destBasketId)
    const destPath = join(destDir, basename(resolvedStored))
    if (destPath === resolvedStored) return
    try {
      await mkdir(destDir, { recursive: true })
      try {
        await rename(resolvedStored, destPath)
      } catch {
        await copyFile(resolvedStored, destPath)
        await unlink(resolvedStored).catch(() => {})
      }
      item.attachment.storedPath = destPath
    } catch {
      // Keep existing path if filesystem move fails
    }
  }

  async _persistState() {
    this.revision += 1
    await atomicWriteJson(this.stateFile, {
      revision: this.revision,
      activeBasketId: this.activeBasketId,
      baskets: this.baskets.slice(0, MAX_BASKETS),
    })
  }

  async _persistConfig() {
    this.revision += 1
    await atomicWriteJson(this.configFile, this.config)
  }

  activeBasket() {
    let found = this.baskets.find((b) => b.id === this.activeBasketId)
    if (!found) {
      found = createEmptyBasket(this.config)
      this.baskets.unshift(found)
      this.activeBasketId = found.id
    }
    return found
  }

  findBasket(id) {
    if (!id) return this.activeBasket()
    const found = this.baskets.find((b) => b.id === id)
    if (!found) throw Error('找不到指定的剪藏篮')
    return found
  }

  findBasketByChat(chatSessionId) {
    if (!chatSessionId) return null
    return this.baskets.find((b) => b.chatSessionId === chatSessionId) || null
  }

  _basketTitle(b) {
    return b.title || b.items[0]?.source?.label || '空收集篮'
  }

  _basketSummaries() {
    return this.baskets.map((b) => ({
      id: b.id,
      title: this._basketTitle(b),
      description: b.description || '',
      keywords: Array.isArray(b.keywords) ? b.keywords : [],
      status: b.status,
      count: b.items.length,
      target: b.target,
      group: b.group,
      updatedAt: b.updatedAt,
      hasProposal: Boolean(b.proposal),
      savedCount: b.savedLinks?.length || 0,
    }))
  }

  snapshot(basketId) {
    const current = basketId ? this.findBasket(basketId) : this.activeBasket()
    const latestUndo = this._undoHistory[0] || null
    return {
      revision: this.revision,
      config: this.redactedConfig(),
      activeBasketId: this.activeBasketId,
      basket: current,
      baskets: this._basketSummaries(),
      lastUndo: latestUndo
        ? { id: latestUndo.id, summary: latestUndo.summary, createdAt: latestUndo.createdAt }
        : null,
      lastAutoBucket: this._lastAutoBucket,
    }
  }

  updateConfig(patch) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const prevDefaultTarget = this.config.defaultTarget
      const prevDefaultGroup = this.config.defaultGroup
      this.config = sanitizeConfig({ ...this.config, ...(patch || {}) }, this.config)
      this._envInfo = await resolveOpenAiEnv(this.root, this.config.autoBucket?.openai || {}).catch(() => null)
      // If active basket is still empty and matched old defaults, follow the updated default cleanly.
      const active = this.activeBasket()
      if (active.items.length === 0) {
        if (active.target === prevDefaultTarget) active.target = this.config.defaultTarget
        if (active.group === prevDefaultGroup) active.group = this.config.defaultGroup
      }
      await this._persistConfig()
      await this._persistState()
      return this.snapshot()
    })
  }

  addClip(payload = {}, basketId = '') {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const extracted = extractClipContent({
        html: typeof payload.html === 'string' ? payload.html.slice(0, MAX_CLIP_CHARS * 4) : '',
        text: typeof payload.text === 'string' ? payload.text.slice(0, MAX_CLIP_CHARS) : '',
        markdown: typeof payload.markdown === 'string' ? payload.markdown.slice(0, MAX_CLIP_CHARS) : '',
        appName: payload.appName || payload.source?.appName || '',
        bundleId: payload.bundleId || payload.source?.bundleId || '',
        windowTitle: payload.windowTitle || payload.source?.windowTitle || '',
        url: payload.url || payload.source?.url || '',
      })
      if (!extracted.markdown.trim()) {
        throw Error('没有可收集的文本内容')
      }
      let basket = this._prepareTargetBasketForAppend(basketId, {
        fallbackToActive: Boolean(payload.fallbackToActive),
      })
      if (basket.items.length >= MAX_ITEMS_PER_BASKET) {
        throw Error(`当前收集篮已达上限（${MAX_ITEMS_PER_BASKET} 条），请先整理或新建收集篮`)
      }
      const item = {
        id: 'clip-' + randomUUID(),
        markdown: extracted.markdown.slice(0, MAX_CLIP_CHARS),
        plainText: extracted.plainText.slice(0, MAX_CLIP_CHARS),
        strategy: extracted.strategy,
        features: extracted.features,
        source: {
          label: extracted.sourceLabel,
          appName: String(payload.appName || payload.source?.appName || '').slice(0, 120),
          bundleId: String(payload.bundleId || payload.source?.bundleId || '').slice(0, 160),
          windowTitle: String(payload.windowTitle || payload.source?.windowTitle || '').slice(0, 240),
          url: String(payload.url || payload.source?.url || '').slice(0, 1024),
        },
        note: String(payload.note || '').trim().slice(0, 4000),
        createdAt: nowIso(),
      }
      basket.items.push(item)
      basket.updatedAt = item.createdAt
      if (basket.status === 'archived') basket.status = 'active'
      if (payload.activateTarget) this.activeBasketId = basket.id
      await this._persistState()
      return {
        item,
        basketId: basket.id,
        basketTitle: this._basketTitle(basket),
        activeBasketId: this.activeBasketId,
        baskets: this._basketSummaries(),
        count: basket.items.length,
        label: item.source.label,
        features: item.features,
        strategy: item.strategy,
        revision: this.revision,
      }
    })
  }

  _prepareTargetBasketForAppend(basketId = '', { fallbackToActive = false } = {}) {
    let basket
    let resolvedExplicit = false
    if (basketId) {
      const found = this.baskets.find((b) => b.id === basketId)
      if (found) {
        basket = found
        resolvedExplicit = true
      } else if (fallbackToActive) {
        basket = this.activeBasket()
      } else {
        throw Error('找不到指定的剪藏篮')
      }
    } else {
      basket = this.activeBasket()
    }
    if (basket.status === 'archived' && !resolvedExplicit) {
      basket = createEmptyBasket(this.config)
      this.baskets.unshift(basket)
      this.activeBasketId = basket.id
    }
    return basket
  }

  addFiles(payload = {}, basketId = '') {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this._prepareTargetBasketForAppend(basketId, {
        fallbackToActive: Boolean(payload.fallbackToActive),
      })
      const remaining = MAX_ITEMS_PER_BASKET - basket.items.length
      if (remaining <= 0) {
        throw Error(`当前收集篮已达上限（${MAX_ITEMS_PER_BASKET} 条），请先整理或新建收集篮`)
      }

      let refs = Array.isArray(payload.files) ? payload.files : []
      if (refs.length === 0 && typeof payload.text === 'string' && payload.text.trim()) {
        refs = parseLocalPathReferences(payload.text)
      }
      if (refs.length === 0) {
        throw Error('没有可识别的本地文件路径')
      }

      const { items, warnings, skippedCount } = await ingestLocalFileRefs({
        files: refs,
        attachmentsDir: this.attachmentsDir,
        basketId: basket.id,
        maxClipChars: MAX_CLIP_CHARS,
        appName: String(payload.appName || payload.source?.appName || '悬浮窗拖入').slice(0, 120),
        bundleId: String(payload.bundleId || payload.source?.bundleId || '').slice(0, 160),
        windowTitle: String(payload.windowTitle || payload.source?.windowTitle || '').slice(0, 240),
      })

      const accepted = items.slice(0, remaining)
      const overflow = items.length - accepted.length
      const finalWarnings = [...warnings]
      if (overflow > 0) {
        finalWarnings.push(`收集篮已接近上限，已跳过多余的 ${overflow} 份文档`)
      }

      for (const item of accepted) {
        basket.items.push(item)
        basket.updatedAt = item.createdAt
      }
      if (basket.status === 'archived') basket.status = 'active'
      await this._persistState()

      const summaries = accepted.map((item) => ({
        id: item.id,
        label: item.source?.label || item.attachment?.fileName || '文档',
        fileName: item.attachment?.fileName || item.source?.label || '文档',
        lineRange: item.attachment?.lineRange || null,
        kind: item.attachment?.kind || 'file',
        features: item.features || [],
      }))

      return {
        ...this.snapshot(basket.id),
        basketId: basket.id,
        count: basket.items.length,
        addedCount: accepted.length,
        skippedCount: skippedCount + overflow,
        label: summaries[0]?.label || '文档',
        items: summaries,
        warnings: finalWarnings,
      }
    })
  }

  uploadFiles(payload = {}, basketId = '') {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this._prepareTargetBasketForAppend(basketId)
      const remaining = MAX_ITEMS_PER_BASKET - basket.items.length
      if (remaining <= 0) {
        throw Error(`当前收集篮已达上限（${MAX_ITEMS_PER_BASKET} 条），请先整理或新建收集篮`)
      }

      const { items, warnings, skippedCount } = await ingestUploadedFiles({
        files: Array.isArray(payload.files) ? payload.files : [],
        attachmentsDir: this.attachmentsDir,
        basketId: basket.id,
        maxClipChars: MAX_CLIP_CHARS,
        appName: String(payload.appName || '网页拖入文档').slice(0, 120),
      })

      const accepted = items.slice(0, remaining)
      const overflow = items.length - accepted.length
      const finalWarnings = [...warnings]
      if (overflow > 0) {
        finalWarnings.push(`收集篮已接近上限，已跳过多余的 ${overflow} 份文档`)
      }

      for (const item of accepted) {
        basket.items.push(item)
        basket.updatedAt = item.createdAt
      }
      if (basket.status === 'archived') basket.status = 'active'
      await this._persistState()

      const summaries = accepted.map((item) => ({
        id: item.id,
        label: item.source?.label || item.attachment?.fileName || '文档',
        fileName: item.attachment?.fileName || item.source?.label || '文档',
        lineRange: item.attachment?.lineRange || null,
        kind: item.attachment?.kind || 'file',
        features: item.features || [],
      }))

      return {
        ...this.snapshot(basket.id),
        basketId: basket.id,
        count: basket.items.length,
        addedCount: accepted.length,
        skippedCount: skippedCount + overflow,
        label: summaries[0]?.label || '文档',
        items: summaries,
        warnings: finalWarnings,
      }
    })
  }

  findAttachmentFile(basketId, itemId) {
    const basket = this.baskets.find((b) => b.id === basketId)
    if (!basket) return null
    const item = basket.items.find((x) => x.id === itemId)
    const storedPath = item?.attachment?.storedPath
    if (!storedPath || typeof storedPath !== 'string') return null
    const resolvedStored = resolve(storedPath)
    const resolvedBase = resolve(this.attachmentsDir)
    if (!resolvedStored.startsWith(resolvedBase + '/')) return null
    return {
      storedPath: resolvedStored,
      fileName: item.attachment.fileName || 'attachment',
      ext: item.attachment.ext || '',
      mimeType: item.attachment.mimeType || mimeTypeForExt('.' + (item.attachment.ext || '')),
    }
  }

  updateItem(basketId, itemId, patch = {}) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this.findBasket(basketId)
      const item = basket.items.find((x) => x.id === itemId)
      if (!item) throw Error('找不到该片段')
      if (typeof patch.markdown === 'string') {
        const nextMd = patch.markdown.slice(0, MAX_CLIP_CHARS).trim()
        if (!nextMd) throw Error('片段正文不能为空')
        item.markdown = nextMd
        item.features = detectMarkdownFeatures(nextMd)
      }
      if (typeof patch.note === 'string') {
        item.note = patch.note.trim().slice(0, 4000)
      }
      basket.updatedAt = nowIso()
      await this._persistState()
      return this.snapshot(basket.id)
    })
  }

  removeItem(basketId, itemId) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this.findBasket(basketId)
      const before = basket.items.length
      basket.items = basket.items.filter((x) => x.id !== itemId)
      if (basket.items.length === before) throw Error('找不到该片段')
      basket.updatedAt = nowIso()
      await this._persistState()
      return this.snapshot(basket.id)
    })
  }

  removeItems(basketId, itemIds = []) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this.findBasket(basketId)
      const idSet = new Set((Array.isArray(itemIds) ? itemIds : []).map((x) => String(x || '').trim()).filter(Boolean))
      if (!idSet.size) throw Error('请先选择要移除的片段')
      const before = basket.items.length
      basket.items = basket.items.filter((x) => !idSet.has(x.id))
      const removedCount = before - basket.items.length
      if (!removedCount) throw Error('未找到匹配的片段')
      basket.updatedAt = nowIso()
      await this._persistState()
      return { ...this.snapshot(basket.id), removedCount }
    })
  }

  reorderItems(basketId, ids) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this.findBasket(basketId)
      if (!Array.isArray(ids) || ids.length !== basket.items.length) throw Error('片段排序参数无效')
      const byId = new Map(basket.items.map((x) => [x.id, x]))
      const next = []
      for (const id of ids) {
        const found = byId.get(id)
        if (!found) throw Error('片段排序包含未知条目')
        next.push(found)
        byId.delete(id)
      }
      basket.items = next
      basket.updatedAt = nowIso()
      await this._persistState()
      return this.snapshot(basket.id)
    })
  }

  moveItem(
    fromBasketId,
    toBasketId,
    itemId,
    { createNew = false, newTitle = '', activateTarget = false, itemIds = null } = {},
  ) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const fromBasket = this.findBasket(fromBasketId)
      const requestedIds = Array.isArray(itemIds) && itemIds.length > 0
        ? [...new Set(itemIds.map((id) => String(id || '').trim()).filter(Boolean))]
        : itemId
          ? [String(itemId)]
          : []
      if (requestedIds.length === 0) throw Error('找不到要移动的片段')

      const idSet = new Set(requestedIds)
      const matchedItems = fromBasket.items.filter((x) => idSet.has(x.id))
      if (matchedItems.length === 0) throw Error('找不到要移动的片段')

      let toBasket
      if (createNew) {
        toBasket = createEmptyBasket(this.config)
        if (typeof newTitle === 'string' && newTitle.trim()) {
          toBasket.title = newTitle.trim().slice(0, 160)
        }
        const fromIdx = this.baskets.findIndex((b) => b.id === fromBasket.id)
        const insertAt = fromIdx >= 0 ? fromIdx + 1 : 0
        this.baskets.splice(insertAt, 0, toBasket)
        if (this.baskets.length > MAX_BASKETS) {
          this.baskets = this.baskets.filter(
            (b, i) => i < MAX_BASKETS || b.id === fromBasket.id || b.id === toBasket.id,
          )
        }
      } else {
        if (!toBasketId) throw Error('请指定目标收集篮')
        toBasket = this.findBasket(toBasketId)
        if (toBasket.id === fromBasket.id) {
          if (activateTarget && this.activeBasketId !== toBasket.id) {
            this.activeBasketId = toBasket.id
            await this._persistState()
          }
          return {
            ...this.snapshot(activateTarget ? toBasket.id : fromBasket.id),
            unchanged: true,
            movedCount: 0,
            movedTo: {
              id: toBasket.id,
              title: this._basketTitle(toBasket),
              count: toBasket.items.length,
              createdNew: false,
            },
          }
        }
        if (toBasket.items.length + matchedItems.length > MAX_ITEMS_PER_BASKET) {
          throw Error(`目标收集篮已达上限（${MAX_ITEMS_PER_BASKET} 条）`)
        }
      }

      fromBasket.items = fromBasket.items.filter((x) => !idSet.has(x.id))
      const undoMoves = []
      for (const item of matchedItems) {
        undoMoves.push({
          itemId: item.id,
          fromBasketId: fromBasket.id,
          toBasketId: toBasket.id,
          prevBucketMeta: item.bucketMeta ? { ...item.bucketMeta } : null,
        })
        await this._moveAttachmentFile(item, toBasket.id)
        item.bucketMeta = sanitizeBucketMeta({
          method: 'manual',
          fromBasketId: fromBasket.id,
          reason: createNew ? '手动移入新桶' : '手动移桶',
        })
        toBasket.items.push(item)
      }

      const ts = nowIso()
      fromBasket.updatedAt = ts
      toBasket.updatedAt = ts
      if (toBasket.status === 'archived') toBasket.status = 'active'
      if (activateTarget) this.activeBasketId = toBasket.id
      const undoId = this._pushUndo({
        summary: `已将 ${matchedItems.length} 条片段移至「${this._basketTitle(toBasket)}」`,
        moves: undoMoves,
        createdBasketIds: createNew ? [toBasket.id] : [],
      })
      await this._persistState()

      return {
        ...this.snapshot(activateTarget ? toBasket.id : fromBasket.id),
        movedCount: matchedItems.length,
        undoId,
        movedTo: {
          id: toBasket.id,
          title: this._basketTitle(toBasket),
          count: toBasket.items.length,
          createdNew: Boolean(createNew),
        },
      }
    })
  }

  applyBucketPlan(planEntries = [], { activateLast = false, guardOrigin = false } = {}) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const entries = Array.isArray(planEntries) ? planEntries : []
      const warnings = []
      const undoMoves = []
      const createdBaskets = []
      const createdByTitle = new Map()
      const ts = nowIso()
      let movedCount = 0
      let skippedCount = 0
      let lastTargetBasket = null

      for (const entry of entries) {
        const itemId = String(entry?.itemId || '').trim()
        if (!itemId) {
          skippedCount += 1
          continue
        }
        let fromBasket = entry.fromBasketId ? this.baskets.find((b) => b.id === entry.fromBasketId) : null
        let item = fromBasket?.items.find((x) => x.id === itemId) || null
        if (!item && !guardOrigin) {
          for (const b of this.baskets) {
            const found = b.items.find((x) => x.id === itemId)
            if (found) {
              fromBasket = b
              item = found
              break
            }
          }
        }
        if (!fromBasket || !item) {
          skippedCount += 1
          continue
        }

        const decision = entry.decision || (entry.createNew ? 'new' : entry.basketId || entry.toBasketId ? 'existing' : 'keep')
        if (decision === 'keep') continue

        let toBasket = null
        let createdNew = false
        if (entry.createNew || decision === 'new') {
          const cleanTitle = String(entry.newTitle || '').trim().slice(0, 60)
          if (!cleanTitle) {
            skippedCount += 1
            continue
          }
          const titleKey = cleanTitle.toLowerCase()
          const existingMatch =
            createdByTitle.get(titleKey) ||
            this.baskets.find(
              (b) => b.status !== 'archived' && String(b.title || '').trim().toLowerCase() === titleKey,
            )
          if (existingMatch) {
            toBasket = existingMatch
          } else {
            if (this.baskets.length >= MAX_BASKETS) {
              warnings.push(`收集篮总数已达上限（${MAX_BASKETS}），无法继续新建「${cleanTitle}」`)
              skippedCount += 1
              continue
            }
            toBasket = createEmptyBasket(this.config)
            toBasket.title = cleanTitle
            const fromIdx = this.baskets.findIndex((b) => b.id === fromBasket.id)
            this.baskets.splice(fromIdx >= 0 ? fromIdx + 1 : 0, 0, toBasket)
            createdByTitle.set(titleKey, toBasket)
            createdBaskets.push({ id: toBasket.id, title: cleanTitle })
            createdNew = true
          }
        } else {
          const targetId = String(entry.toBasketId || entry.basketId || '').trim()
          toBasket = this.baskets.find((b) => b.id === targetId) || null
          if (!toBasket) {
            warnings.push(`目标收集篮不存在，已跳过 1 条片段`)
            skippedCount += 1
            continue
          }
        }

        const nextMeta = sanitizeBucketMeta({
          method: entry.method === 'rule' ? 'rule' : entry.method === 'llm' ? 'llm' : 'manual',
          ruleId: entry.ruleId,
          ruleName: entry.ruleName,
          confidence: entry.confidence,
          reason: entry.reason,
          source: entry.source,
          model: entry.model,
          fromBasketId: toBasket.id !== fromBasket.id ? fromBasket.id : item.bucketMeta?.fromBasketId || '',
          routedAt: ts,
        })

        if (toBasket.id === fromBasket.id) {
          item.bucketMeta = nextMeta
          fromBasket.updatedAt = ts
          lastTargetBasket = toBasket
          continue
        }

        if (toBasket.items.length >= MAX_ITEMS_PER_BASKET) {
          warnings.push(`目标收集篮「${this._basketTitle(toBasket)}」已满（${MAX_ITEMS_PER_BASKET} 条）`)
          skippedCount += 1
          continue
        }

        undoMoves.push({
          itemId: item.id,
          fromBasketId: fromBasket.id,
          toBasketId: toBasket.id,
          prevBucketMeta: item.bucketMeta ? { ...item.bucketMeta } : null,
        })
        fromBasket.items = fromBasket.items.filter((x) => x.id !== item.id)
        await this._moveAttachmentFile(item, toBasket.id)
        item.bucketMeta = nextMeta
        toBasket.items.push(item)
        fromBasket.updatedAt = ts
        toBasket.updatedAt = ts
        if (toBasket.status === 'archived') toBasket.status = 'active'
        movedCount += 1
        lastTargetBasket = toBasket
        if (createdNew) {
          // Already recorded above
        }
      }

      if (activateLast && lastTargetBasket) {
        this.activeBasketId = lastTargetBasket.id
      }
      const undoId =
        undoMoves.length > 0
          ? this._pushUndo({
              summary:
                createdBaskets.length > 0
                  ? `已分桶移动 ${movedCount} 条（新建 ${createdBaskets.length} 个桶）`
                  : `已分桶移动 ${movedCount} 条片段`,
              moves: undoMoves,
              createdBasketIds: createdBaskets.map((b) => b.id),
            })
          : ''
      if (movedCount > 0 || createdBaskets.length > 0 || entries.length > 0) {
        await this._persistState()
      }

      return {
        ...this.snapshot(activateLast && lastTargetBasket ? lastTargetBasket.id : undefined),
        movedCount,
        createdCount: createdBaskets.length,
        skippedCount,
        createdBaskets,
        undoId,
        warnings,
        lastTarget: lastTargetBasket
          ? { id: lastTargetBasket.id, title: this._basketTitle(lastTargetBasket), count: lastTargetBasket.items.length }
          : null,
      }
    })
  }

  undoMove(undoId = '') {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const idx = undoId
        ? this._undoHistory.findIndex((u) => u.id === undoId)
        : 0
      if (idx < 0 || !this._undoHistory[idx]) {
        throw Error('没有可撤销的移桶记录')
      }
      const record = this._undoHistory.splice(idx, 1)[0]
      let restoredCount = 0
      let skippedCount = 0
      const ts = nowIso()

      for (const mv of [...record.moves].reverse()) {
        const curBasket = this.baskets.find((b) => b.items.some((x) => x.id === mv.itemId))
        const origBasket = this.baskets.find((b) => b.id === mv.fromBasketId)
        if (!curBasket || !origBasket) {
          skippedCount += 1
          continue
        }
        const item = curBasket.items.find((x) => x.id === mv.itemId)
        if (!item) {
          skippedCount += 1
          continue
        }
        if (curBasket.id !== origBasket.id) {
          if (origBasket.items.length >= MAX_ITEMS_PER_BASKET) {
            skippedCount += 1
            continue
          }
          curBasket.items = curBasket.items.filter((x) => x.id !== item.id)
          await this._moveAttachmentFile(item, origBasket.id)
          origBasket.items.push(item)
          curBasket.updatedAt = ts
          origBasket.updatedAt = ts
        }
        if (mv.prevBucketMeta) item.bucketMeta = mv.prevBucketMeta
        else delete item.bucketMeta
        restoredCount += 1
      }

      // Remove empty baskets that were auto-created specifically by that undone operation
      let removedEmptyCount = 0
      for (const createdId of record.createdBasketIds || []) {
        if (this.baskets.length <= 1) break
        const target = this.baskets.find((b) => b.id === createdId)
        if (target && target.items.length === 0 && !target.proposal && !(target.savedLinks?.length)) {
          this.baskets = this.baskets.filter((b) => b.id !== createdId)
          if (this.activeBasketId === createdId) {
            this.activeBasketId = this.baskets[0].id
          }
          removedEmptyCount += 1
        }
      }

      await this._persistState()
      return {
        ...this.snapshot(),
        restoredCount,
        skippedCount,
        removedEmptyCount,
      }
    })
  }

  updateBasket(basketId, patch = {}) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this.findBasket(basketId)
      if (typeof patch.title === 'string') basket.title = patch.title.trim().slice(0, 160)
      if (typeof patch.description === 'string') basket.description = patch.description.trim().slice(0, 400)
      if (patch.keywords !== undefined) basket.keywords = cleanBasketKeywords(patch.keywords)
      if (patch.status === 'active' || patch.status === 'archived') basket.status = patch.status
      if (patch.target && CLIP_TARGETS.includes(patch.target)) basket.target = patch.target
      if (patch.group && CLIP_GROUPS.includes(patch.group)) basket.group = patch.group
      basket.updatedAt = nowIso()
      await this._persistState()
      return this.snapshot(basket.id)
    })
  }

  mergeBaskets(sourceBasketId, targetBasketId, { deleteSource = false, archiveSource = true } = {}) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const source = this.findBasket(sourceBasketId)
      const target = this.findBasket(targetBasketId)
      if (source.id === target.id) throw Error('不能将收集篮合并到自身')
      if (target.items.length + source.items.length > MAX_ITEMS_PER_BASKET) {
        throw Error(`合并后超出上限（${MAX_ITEMS_PER_BASKET} 条），请先清理部分片段`)
      }

      const ts = nowIso()
      const undoMoves = []
      const itemsToMove = [...source.items]
      source.items = []
      for (const item of itemsToMove) {
        undoMoves.push({
          itemId: item.id,
          fromBasketId: source.id,
          toBasketId: target.id,
          prevBucketMeta: item.bucketMeta ? { ...item.bucketMeta } : null,
        })
        await this._moveAttachmentFile(item, target.id)
        item.bucketMeta = sanitizeBucketMeta({
          method: 'manual',
          fromBasketId: source.id,
          reason: `合并自「${this._basketTitle(source)}」`,
          routedAt: ts,
        })
        target.items.push(item)
      }
      target.updatedAt = ts
      if (target.status === 'archived') target.status = 'active'

      let deletedSource = false
      if (deleteSource && this.baskets.length > 1) {
        this.baskets = this.baskets.filter((b) => b.id !== source.id)
        deletedSource = true
      } else {
        source.updatedAt = ts
        if (archiveSource) source.status = 'archived'
      }
      if (this.activeBasketId === source.id) {
        this.activeBasketId = target.id
      }
      const undoId = this._pushUndo({
        summary: `已将「${this._basketTitle(source)}」的 ${itemsToMove.length} 条片段合并到「${this._basketTitle(target)}」`,
        moves: undoMoves,
      })
      await this._persistState()
      return {
        ...this.snapshot(target.id),
        mergedCount: itemsToMove.length,
        deletedSource,
        undoId,
        targetTitle: this._basketTitle(target),
      }
    })
  }

  deleteBasket(basketId, { moveItemsToBasketId = '' } = {}) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this.findBasket(basketId)
      if (this.baskets.length <= 1) {
        throw Error('至少需要保留一个收集篮')
      }
      let movedCount = 0
      if (basket.items.length > 0 && moveItemsToBasketId) {
        const dest = this.findBasket(moveItemsToBasketId)
        if (dest.id === basket.id) throw Error('请选择不同的目标收集篮')
        if (dest.items.length + basket.items.length > MAX_ITEMS_PER_BASKET) {
          throw Error(`目标收集篮「${this._basketTitle(dest)}」容量不足（上限 ${MAX_ITEMS_PER_BASKET} 条）`)
        }
        const ts = nowIso()
        for (const item of basket.items) {
          await this._moveAttachmentFile(item, dest.id)
          dest.items.push(item)
        }
        movedCount = basket.items.length
        dest.updatedAt = ts
        if (dest.status === 'archived') dest.status = 'active'
      }
      const deletedTitle = this._basketTitle(basket)
      this.baskets = this.baskets.filter((b) => b.id !== basket.id)
      if (this.activeBasketId === basket.id) {
        this.activeBasketId = (this.baskets.find((b) => b.status !== 'archived') || this.baskets[0]).id
      }
      await this._persistState()
      return {
        ...this.snapshot(this.activeBasketId),
        deletedId: basket.id,
        deletedTitle,
        movedCount,
      }
    })
  }

  pruneEmptyBaskets() {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const removable = this.baskets.filter(
        (b) =>
          b.id !== this.activeBasketId &&
          b.status === 'archived' &&
          b.items.length === 0 &&
          !b.proposal &&
          !(b.savedLinks?.length),
      )
      if (!removable.length) {
        return { ...this.snapshot(), removedCount: 0 }
      }
      const removeSet = new Set(removable.map((b) => b.id))
      const kept = this.baskets.filter((b) => !removeSet.has(b.id))
      if (!kept.length) {
        return { ...this.snapshot(), removedCount: 0 }
      }
      this.baskets = kept
      await this._persistState()
      return { ...this.snapshot(), removedCount: removable.length }
    })
  }

  clearBasket(basketId) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this.findBasket(basketId)
      basket.items = []
      basket.proposal = null
      basket.updatedAt = nowIso()
      await this._persistState()
      return this.snapshot(basket.id)
    })
  }

  setOptions(basketId, options = {}) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this.findBasket(basketId)
      if (options.target && CLIP_TARGETS.includes(options.target)) basket.target = options.target
      if (options.group && CLIP_GROUPS.includes(options.group)) basket.group = options.group
      if (typeof options.title === 'string') basket.title = options.title.trim().slice(0, 160)
      if (typeof options.description === 'string') basket.description = options.description.trim().slice(0, 400)
      if (options.keywords !== undefined) basket.keywords = cleanBasketKeywords(options.keywords)
      if (options.status === 'active' || options.status === 'archived') basket.status = options.status
      basket.updatedAt = nowIso()
      await this._persistState()
      return this.snapshot(basket.id)
    })
  }

  newBasket({ archiveCurrent = true, force = false, title = '', description = '', keywords = [], target = '', group = '', status = 'active' } = {}) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const current = this.activeBasket()
      if (!force) {
        if (archiveCurrent && current.items.length > 0) {
          current.status = 'archived'
          current.updatedAt = nowIso()
        } else if (current.items.length === 0 && !current.proposal && !title) {
          // Reuse existing empty basket
          return this.snapshot(current.id)
        }
      }
      const fresh = createEmptyBasket(this.config)
      if (typeof title === 'string' && title.trim()) fresh.title = title.trim().slice(0, 160)
      if (typeof description === 'string' && description.trim()) fresh.description = description.trim().slice(0, 400)
      if (keywords !== undefined) fresh.keywords = cleanBasketKeywords(keywords)
      if (target && CLIP_TARGETS.includes(target)) fresh.target = target
      if (group && CLIP_GROUPS.includes(group)) fresh.group = group
      if (status === 'archived') fresh.status = 'archived'
      this.baskets.unshift(fresh)
      if (this.baskets.length > MAX_BASKETS) this.baskets.length = MAX_BASKETS
      if (fresh.status !== 'archived') {
        this.activeBasketId = fresh.id
      }
      await this._persistState()
      return this.snapshot(fresh.id)
    })
  }

  selectBasket(basketId) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this.findBasket(basketId)
      this.activeBasketId = basket.id
      await this._persistState()
      return this.snapshot(basket.id)
    })
  }

  setProposal(basketId, proposal) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this.findBasket(basketId)
      basket.proposal = proposal
      basket.updatedAt = nowIso()
      await this._persistState()
      return proposal
    })
  }

  dismissProposal(basketId, proposalId) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this.findBasket(basketId)
      if (!proposalId || basket.proposal?.id === proposalId) {
        basket.proposal = null
        basket.updatedAt = nowIso()
        await this._persistState()
      }
      return this.snapshot(basket.id)
    })
  }

  findBasketForNote({ target = '', id = '', sourceBasketId = '' } = {}) {
    const cleanTarget = String(target || '').trim()
    const cleanId = String(id || '').trim()
    const cleanBasketId = String(sourceBasketId || '').trim()
    let matched = null
    if (cleanId && cleanTarget) {
      matched =
        this.baskets.find((b) =>
          (b.savedLinks || []).some(
            (link) =>
              link &&
              link.id === cleanId &&
              (link.target === cleanTarget || (!link.target && cleanTarget === 'notes')),
          ),
        ) || null
    }
    if (!matched && cleanBasketId) {
      matched = this.baskets.find((b) => b.id === cleanBasketId) || null
    }
    if (!matched) return { basket: null, siblings: [] }
    const seen = new Set()
    const siblings = []
    for (const link of matched.savedLinks || []) {
      if (!link?.id) continue
      const key = `${link.target || 'notes'}::${link.id}`
      if (seen.has(key)) continue
      seen.add(key)
      siblings.push({
        ...link,
        basketId: matched.id,
      })
    }
    return {
      basket: {
        id: matched.id,
        title: matched.title || (matched.items?.length ? `剪藏篮 (${matched.items.length} 条)` : '剪藏篮'),
        status: matched.status || 'active',
        count: matched.items?.length || 0,
        savedCount: siblings.length,
        updatedAt: matched.updatedAt || '',
      },
      siblings,
    }
  }

  recordSave(basketId, receipt) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this.findBasket(basketId)
      const enriched = receipt && typeof receipt === 'object' ? { ...receipt, basketId: basket.id } : receipt
      basket.savedLinks = [enriched, ...(basket.savedLinks || [])].slice(0, 30)
      basket.proposal = null
      basket.updatedAt = nowIso()
      if (this.config.autoClearAfterSave && basket.items.length > 0) {
        basket.status = 'archived'
        const fresh = createEmptyBasket(this.config)
        this.baskets.unshift(fresh)
        if (this.baskets.length > MAX_BASKETS) this.baskets.length = MAX_BASKETS
        this.activeBasketId = fresh.id
      }
      await this._persistState()
      return this.snapshot()
    })
  }
}

export function formatClipsAsMarkdown(basket, { userNote = '', preserveSourceMeta = true } = {}) {
  const sections = []
  const sources = [...new Set(basket.items.map((x) => x.source?.label).filter(Boolean))]
  const headerLines = [
    `> 跨端讨论摘录 · 整理日期：${todayStr()}${sources.length ? ' · 来源：' + sources.join(' / ') : ''}`,
  ]
  if (userNote.trim()) {
    sections.push('## 核心判断与补充\n\n' + userNote.trim())
  }
  const clipBlocks = basket.items.map((item, idx) => {
    const parts = []
    const label = item.source?.label || '摘录'
    const meta = [label, formatLocalTime(item.createdAt), item.source?.windowTitle].filter(Boolean).join(' · ')
    parts.push(`### 片段 ${idx + 1}：${label}`)
    if (preserveSourceMeta) {
      const filePart = item.source?.filePath
        ? `\n> 文件：\`${item.source.filePath}${item.attachment?.lineRange ? `:${item.attachment.lineRange}` : ''}\``
        : ''
      const urlPart = item.source?.url && !item.source.url.startsWith('file://') ? `\n> 链接：${item.source.url}` : ''
      parts.push(`> 来源：${meta}${filePart}${urlPart}`)
    }
    if (item.note) {
      parts.push(`**个人批注**：${item.note}`)
    }
    parts.push(item.markdown)
    return parts.join('\n\n')
  })
  sections.push('## 讨论摘录\n\n' + clipBlocks.join('\n\n---\n\n'))
  return headerLines.join('\n') + '\n\n' + sections.join('\n\n')
}

function buildQuickFrontmatter(title, basket, group, extra = {}) {
  const sources = [...new Set((basket?.items || []).map((x) => x.source?.label).filter(Boolean))]
  const docType = group === '每日日志' ? 'daily_log' : group === '外部资料' ? 'reference' : 'topic'
  const lines = [
    '---',
    `type: ${extra.docType || docType}`,
    `title: ${JSON.stringify(title)}`,
    `date: ${JSON.stringify(todayStr())}`,
    `updated_at: ${JSON.stringify(todayStr())}`,
    `topics: ${JSON.stringify(extra.topics || [])}`,
    `tags: ${JSON.stringify(extra.tags || ['AI讨论摘录', ...sources])}`,
    `research_problems: []`,
    `sources: ${JSON.stringify(sources)}`,
    ...(basket?.id ? [`source_basket_id: ${JSON.stringify(basket.id)}`] : []),
    ...(basket?.title ? [`source_basket_title: ${JSON.stringify(basket.title)}`] : []),
    `retrieval_summary: ${JSON.stringify(extra.summary || `来自 ${sources.join('、') || 'AI 对话'} 的 ${basket?.items?.length || 0} 条讨论摘录整理。`)}`,
    `retrieval_keywords: ${JSON.stringify(sources)}`,
    `retrieval_questions: []`,
    '---',
  ]
  return lines.join('\n')
}

function resolveJournalSpace(journals, target) {
  if (target === 'notes') return journals?.notes || null
  if (target === 'journal') return journals?.journal || null
  return null
}

export async function searchDestinationNotes({ root, journals, notesStorage = {}, target = 'notes', query = '', limit = 25 }) {
  const targets = target === 'all' || target === 'auto' ? ['notes', 'journal', 'research-notes'] : [target]
  const results = []
  for (const t of targets) {
    if (t === 'notes' || t === 'journal') {
      const space = resolveJournalSpace(journals, t)
      if (!space?.journal) continue
      const catalog = await space.journal.catalog().catch(() => null)
      if (!catalog) continue
      const rows = space.journal.list(catalog, query).slice(0, limit)
      for (const r of rows) {
        results.push({
          target: t,
          targetLabel: t === 'notes' ? '普通笔记' : '具身学习日志',
          id: r.id,
          title: r.title,
          group: r.group,
          summary: r.retrieval_summary || r.snippet || '',
          tags: r.tags || [],
          topics: r.topics || [],
        })
      }
    } else if (t === 'research-notes') {
      try {
        const data = await notesCli(
          root,
          ['search', '--query', query || '', '--limit', String(Math.min(limit, 30))],
          notesStorage,
        )
        for (const item of data.items || []) {
          results.push({
            target: 'research-notes',
            targetLabel: '研究笔记库',
            id: item.note_id,
            title: item.title,
            group: item.type || 'discussion',
            summary: item.retrieval_summary || item.summary || '',
            tags: item.tags || [],
            topics: item.topics || [],
            revision: item.revision,
          })
        }
      } catch {
        // If research-notes DB is not initialized yet, skip gracefully in multi-target search
        if (targets.length === 1) throw Error('研究笔记库暂不可用，请确认已初始化 backend.cli init-db')
      }
    }
  }
  return results.slice(0, limit * 2)
}

export async function readDestinationNote({ root, journals, notesStorage = {}, target, id, offset = 0 }) {
  if (target === 'notes' || target === 'journal') {
    const space = resolveJournalSpace(journals, target)
    if (!space?.journal) throw Error('目标笔记空间不可用')
    const catalog = await space.journal.catalog()
    const doc = space.journal.detail(catalog, id === 'today' ? space.journal.today() : id)
    return {
      target,
      id: doc.id,
      title: doc.title,
      group: doc.group,
      exists: doc.exists,
      revision: doc.revision,
      total: doc.body.length,
      body: doc.body.slice(offset, offset + 16000),
      fullBody: doc.body,
    }
  }
  if (target === 'research-notes') {
    const data = await notesCli(root, ['read', id], notesStorage)
    const note = data.items?.[0]
    if (!note) throw Error('找不到该研究笔记')
    return {
      target: 'research-notes',
      id: note.note_id,
      title: note.title,
      group: 'research-notes',
      exists: true,
      revision: note.revision,
      total: note.body.length,
      body: note.body.slice(offset, offset + 16000),
      fullBody: note.body,
    }
  }
  throw Error('未知的目标笔记库')
}

export async function commitDestinationNote({
  root,
  journals,
  notesStorage = {},
  chatSessionId = '',
  basket,
  target,
  mode = 'create',
  group = '专题笔记',
  targetId = '',
  expectedRevision = null,
  title = '',
  body = '',
  noteType = 'discussion',
  topics = [],
  tags = [],
  summary = '',
  requestId = '',
  addFrontmatterIfMissing = false,
}) {
  const effectiveTarget = target === 'auto' ? 'notes' : target
  const safeBody = String(body || '').trim()
  if (!safeBody) throw Error('笔记正文不能为空')
  const reqId = requestId || 'clip-' + randomUUID()

  if (effectiveTarget === 'notes' || effectiveTarget === 'journal') {
    const space = resolveJournalSpace(journals, effectiveTarget)
    if (!space?.journal) throw Error('目标笔记空间不可用')
    const targetLabel = effectiveTarget === 'notes' ? '普通笔记' : '具身学习日志'

    if (mode === 'create') {
      const safeGroup = CLIP_GROUPS.includes(group) ? group : '专题笔记'
      const safeTitle = String(title || '').trim() || `AI讨论摘录-${todayStr()}-${randomUUID().slice(0, 4)}`
      const hasFm = /^\uFEFF?---[ \t]*\r?\n/.test(safeBody)
      const initialBody =
        hasFm || !addFrontmatterIfMissing
          ? safeBody
          : buildQuickFrontmatter(safeTitle, basket, safeGroup, { topics, tags, summary }) + '\n\n' + safeBody
      const saved = await space.journal.create(safeGroup, safeTitle, initialBody)
      return {
        target: effectiveTarget,
        targetLabel,
        mode: 'create',
        id: saved.id,
        title: saved.title,
        group: saved.group,
        revision: saved.revision,
        basketId: basket?.id || '',
        savedAt: nowIso(),
      }
    }

    // append or update existing note
    if (!targetId) throw Error('缺少要补充的目标笔记 ID')
    const catalog = await space.journal.catalog()
    const doc = space.journal.detail(catalog, targetId === 'today' ? space.journal.today() : targetId)
    const rev = expectedRevision ?? doc.revision
    const nextBody =
      mode === 'append'
        ? (doc.body ? doc.body.trimEnd() + '\n\n' : '') + safeBody
        : safeBody
    const saved = await space.journal.save(doc.id, rev, nextBody)
    return {
      target: effectiveTarget,
      targetLabel,
      mode,
      id: saved.id,
      title: doc.title,
      group: doc.group,
      revision: saved.revision,
      basketId: basket?.id || '',
      savedAt: nowIso(),
    }
  }

  if (effectiveTarget === 'research-notes') {
    const safeType = RESEARCH_NOTE_TYPES.includes(noteType) ? noteType : 'discussion'
    const sources = (basket?.items || []).map((item) => {
      if (item.source?.filePath) {
        const range = item.attachment?.lineRange ? `:${item.attachment.lineRange}` : ''
        return {
          kind: 'file',
          label: item.source?.label || item.attachment?.fileName || '本地文档',
          path: `${item.source.filePath}${range}`,
        }
      }
      return {
        kind: item.source?.url ? 'url' : 'chat',
        label: [item.source?.label, item.source?.windowTitle].filter(Boolean).join(' · ') || 'AI 讨论摘录',
        ...(item.source?.url ? { url: item.source.url } : {}),
      }
    })

    if (mode === 'create') {
      const safeTitle = String(title || '').trim() || `AI 讨论摘录（${todayStr()}）`
      const fields = {
        title: safeTitle,
        body: safeBody,
        type: safeType,
        state: 'organized',
        topics: Array.isArray(topics) ? topics : [],
        tags: Array.isArray(tags) ? tags : [],
        ...(summary ? { retrieval_summary: summary } : {}),
        sources: sources.slice(0, 20),
        origin: {
          channel: 'dsh-quick-clip',
          capture: 'reviewed_clip_basket',
          ...(basket?.id ? { basket_id: basket.id } : {}),
        },
        authorship: 'user_reviewed',
      }
      const receipt = await notesCli(
        root,
        ['create', '--file', '-', '--request-id', reqId, '--reason', 'Saved from Quick Clip'],
        notesStorage,
        fields,
      )
      return {
        target: 'research-notes',
        targetLabel: '研究笔记库',
        mode: 'create',
        id: receipt.note.note_id,
        title: receipt.note.title,
        group: receipt.note.type,
        revision: receipt.note.revision,
        viewPath: receipt.path || '',
        viewError: receipt.view_error || null,
        basketId: basket?.id || '',
        savedAt: nowIso(),
      }
    }

    if (!targetId) throw Error('缺少要补充的研究笔记 ID')
    const current = await readDestinationNote({ root, journals, notesStorage, target: 'research-notes', id: targetId })
    const rev = expectedRevision ?? current.revision
    if (mode === 'append') {
      const receipt = await notesCli(
        root,
        ['append', targetId, '--revision', String(rev), '--file', '-', '--request-id', reqId, '--reason', 'Appended from Quick Clip'],
        notesStorage,
        safeBody,
      )
      return {
        target: 'research-notes',
        targetLabel: '研究笔记库',
        mode: 'append',
        id: receipt.note.note_id,
        title: receipt.note.title,
        group: receipt.note.type,
        revision: receipt.note.revision,
        viewPath: receipt.path || '',
        viewError: receipt.view_error || null,
        savedAt: nowIso(),
      }
    }

    const fields = {
      ...(title?.trim() ? { title: title.trim() } : {}),
      body: safeBody,
      ...(summary ? { retrieval_summary: summary } : {}),
      ...(Array.isArray(topics) && topics.length ? { topics } : {}),
      ...(Array.isArray(tags) && tags.length ? { tags } : {}),
    }
    const receipt = await notesCli(
      root,
      ['update', targetId, '--revision', String(rev), '--file', '-', '--request-id', reqId, '--reason', 'Updated from Quick Clip'],
      notesStorage,
      fields,
    )
    return {
      target: 'research-notes',
      targetLabel: '研究笔记库',
      mode: 'update',
      id: receipt.note.note_id,
      title: receipt.note.title,
      group: receipt.note.type,
      revision: receipt.note.revision,
      viewPath: receipt.path || '',
      viewError: receipt.view_error || null,
      savedAt: nowIso(),
    }
  }

  throw Error('不支持的目标笔记库：' + target)
}

export function registerClip(ctx, papers, belongs, scope, options = {}) {
  const prompts = options.prompts || null
  const journals = options.journals || {}
  const notesStorage = options.notesStorage || {}
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const llmCallerOverride = options.llmCallerOverride || null
  const store = new ClipStore(papers.root, { storageDir: options.storageDir })
  let focusSeq = 0
  const json = (data, status = 200) =>
    Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })

  function authorize(session) {
    if (session === 'native-clipper' || session === 'quick-chat') return session
    return scope(session)
  }

  async function maybeAutoBucketAfterIngest({
    originBasketId,
    addedItems = [],
    explicitBasketId = false,
    skipAutoBucket = false,
    forceAutoBucket = false,
    awaitAutoBucket = false,
  }) {
    const abCfg = store.config.autoBucket
    const shouldRun =
      addedItems.length > 0 &&
      (forceAutoBucket || (abCfg?.enabled && abCfg?.autoOnIngest !== false && !explicitBasketId && !skipAutoBucket))
    if (!shouldRun) return null

    // Fast synchronous rule match first (zero latency, safe for Swift 6s timeout)
    const ruleEntries = []
    const unmatchedItems = []
    if (abCfg.mode !== 'llm') {
      for (const item of addedItems) {
        const hit = matchBucketByRules(item, store.baskets, abCfg.rules)
        if (hit) ruleEntries.push({ ...hit, fromBasketId: originBasketId })
        else unmatchedItems.push(item)
      }
    } else {
      unmatchedItems.push(...addedItems)
    }

    let syncResult = null
    if (ruleEntries.length > 0) {
      syncResult = await store.applyBucketPlan(ruleEntries, { activateLast: false, guardOrigin: true })
      for (const entry of ruleEntries) {
        const destBasket = store.baskets.find((b) => b.items.some((x) => x.id === entry.itemId))
        if (destBasket) {
          store.setAutoBucketStatus(entry.itemId, {
            state: 'moved',
            fromBasketId: originBasketId,
            toBasketId: destBasket.id,
            toBasketTitle: store._basketTitle(destBasket),
            basketCount: destBasket.items.length,
            method: 'rule',
            confidence: 1,
            reason: entry.reason || '',
            source: 'rule',
            undoId: syncResult.undoId || '',
          })
        }
      }
      if (syncResult.movedCount > 0) {
        notifyHub('clip.autoBucket', syncResult.lastTarget?.id || originBasketId)
      }
    }

    if (unmatchedItems.length > 0 && abCfg.mode !== 'rules-only') {
      for (const item of unmatchedItems) {
        store.setAutoBucketStatus(item.id, {
          state: 'pending',
          fromBasketId: originBasketId,
          toBasketId: originBasketId,
          toBasketTitle: store._basketTitle(store.baskets.find((b) => b.id === originBasketId) || store.activeBasket()),
          method: 'llm',
          source: abCfg.source,
        })
      }

      const runBgLlm = async () => {
        try {
          const computed = await computeBucketPlan({
            ctx,
            root: papers.root,
            config: store.config.autoBucket,
            items: unmatchedItems,
            baskets: store.baskets,
            fromBasketId: originBasketId,
            fetchImpl,
            llmCallerOverride,
          })
          const actionable = computed.plan.filter((p) => p.decision !== 'keep' && !p.unchanged)
          let applied = null
          if (actionable.length > 0) {
            applied = await store.applyBucketPlan(actionable, { activateLast: false, guardOrigin: true })
          }

          for (const item of unmatchedItems) {
            const p = computed.plan.find((x) => x.itemId === item.id)
            if (computed.llmError && (!p || p.decision === 'keep')) {
              store.setAutoBucketStatus(item.id, {
                state: 'error',
                fromBasketId: originBasketId,
                toBasketId: originBasketId,
                toBasketTitle: store._basketTitle(store.baskets.find((b) => b.id === originBasketId) || store.activeBasket()),
                method: 'llm',
                source: computed.generator?.source || abCfg.source,
                model: computed.generator?.model || '',
                error: computed.llmError,
              })
            } else if (applied && p && p.decision !== 'keep' && !p.unchanged) {
              const destBasket = store.baskets.find((b) => b.items.some((x) => x.id === item.id))
              if (destBasket && destBasket.id !== originBasketId) {
                store.setAutoBucketStatus(item.id, {
                  state: 'moved',
                  fromBasketId: originBasketId,
                  toBasketId: destBasket.id,
                  toBasketTitle: store._basketTitle(destBasket),
                  basketCount: destBasket.items.length,
                  method: p.method || 'llm',
                  confidence: typeof p.confidence === 'number' ? p.confidence : null,
                  reason: p.reason || '',
                  source: p.source || computed.generator?.source || abCfg.source,
                  model: p.model || computed.generator?.model || '',
                  undoId: applied.undoId || '',
                })
              } else {
                store.setAutoBucketStatus(item.id, {
                  state: 'kept',
                  fromBasketId: originBasketId,
                  toBasketId: originBasketId,
                  toBasketTitle: store._basketTitle(store.baskets.find((b) => b.id === originBasketId) || store.activeBasket()),
                  method: p.method || 'llm',
                  confidence: typeof p.confidence === 'number' ? p.confidence : null,
                  reason: p.reason || '已留在当前收集篮',
                  source: p.source || computed.generator?.source || abCfg.source,
                  model: p.model || computed.generator?.model || '',
                })
              }
            } else {
              const curBasket = store.baskets.find((b) => b.id === originBasketId) || store.activeBasket()
              store.setAutoBucketStatus(item.id, {
                state: 'kept',
                fromBasketId: originBasketId,
                toBasketId: curBasket.id,
                toBasketTitle: store._basketTitle(curBasket),
                basketCount: curBasket.items.length,
                method: p?.method || 'llm',
                confidence: typeof p?.confidence === 'number' ? p.confidence : null,
                reason: p?.reason || '未匹配到更合适的其他收集篮',
                source: p?.source || computed.generator?.source || abCfg.source,
                model: p?.model || computed.generator?.model || '',
              })
            }
          }

          if (computed.llmError) {
            console.warn('[clip.autoBucket] classification failed:', computed.llmError)
          }
          notifyHub('clip.autoBucket', applied?.lastTarget?.id || originBasketId)
          if (applied) {
            return { ...applied, generator: computed.generator, llmError: computed.llmError }
          }
          return { movedCount: 0, createdCount: 0, generator: computed.generator, llmError: computed.llmError }
        } catch (err) {
          const msg = err?.message || String(err)
          console.warn('[clip.autoBucket] unexpected error:', msg)
          for (const item of unmatchedItems) {
            store.setAutoBucketStatus(item.id, {
              state: 'error',
              fromBasketId: originBasketId,
              toBasketId: originBasketId,
              method: 'llm',
              source: abCfg.source,
              error: msg,
            })
          }
          notifyHub('clip.autoBucket', originBasketId)
          return { movedCount: 0, createdCount: 0, llmError: msg }
        }
      }

      if (awaitAutoBucket) {
        const llmApplied = await runBgLlm()
        return { syncResult, llmApplied, pending: false }
      }
      store.trackPendingAutoBucket(runBgLlm())
      return { syncResult, llmApplied: null, pending: true }
    }

    return { syncResult, llmApplied: null, pending: false }
  }

  ctx.connection.fetch.register({
    path: '/api/siling.clip',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const q = await request.json()
        authorize(q.session)
        await store.ensureLoaded()

        if (q.op === 'view') {
          if (
            Number.isSafeInteger(q.revision) &&
            q.revision === store.revision &&
            (q.focusSeq === undefined || q.focusSeq === focusSeq) &&
            !q.basketId
          ) {
            return json({ unchanged: true, revision: store.revision, focusSeq })
          }
          return json({ ...store.snapshot(q.basketId), focusSeq, root: papers.root })
        }
        if (q.op === 'focus') {
          focusSeq += 1
          return json({ ok: true, focusSeq, revision: store.revision })
        }
        if (q.op === 'config') {
          const snap = await store.updateConfig(q.config || q)
          return json({ ...snap, root: papers.root })
        }
        if (q.op === 'add') {
          if (!store.config.enabled && !q.force) {
            throw Error('随手剪藏功能当前已关闭，请先在工作台或菜单栏中开启')
          }
          const added = await store.addClip(q, q.basketId || '')
          const autoRes = await maybeAutoBucketAfterIngest({
            originBasketId: added.basketId,
            addedItems: added.item ? [added.item] : [],
            explicitBasketId: Boolean(q.basketId),
            skipAutoBucket: Boolean(q.skipAutoBucket),
            forceAutoBucket: Boolean(q.autoBucket),
            awaitAutoBucket: Boolean(q.awaitAutoBucket),
          })
          const autoBucketEnabled = Boolean(
            store.config.autoBucket?.enabled &&
              store.config.autoBucket?.autoOnIngest !== false &&
              !q.basketId &&
              !q.skipAutoBucket,
          )
          const finalSnap = autoRes?.llmApplied?.basket ? autoRes.llmApplied : autoRes?.syncResult
          if (finalSnap?.lastTarget && (finalSnap.movedCount > 0 || finalSnap.createdCount > 0)) {
            const movedItem = finalSnap.baskets
              ? store.baskets.find((b) => b.id === finalSnap.lastTarget.id)?.items.find((x) => x.id === added.item?.id)
              : null
            const itemStatus = added.item?.id ? store.getAutoBucketStatus(added.item.id) : null
            notifyHub('clip.add', finalSnap.lastTarget.id)
            return json({
              ...added,
              item: movedItem || added.item,
              basketId: finalSnap.lastTarget.id,
              basketTitle: finalSnap.lastTarget.title,
              count: finalSnap.lastTarget.count,
              baskets: finalSnap.baskets,
              revision: finalSnap.revision,
              autoBucketEnabled,
              autoBucketPending: Boolean(autoRes?.pending),
              autoBucketed: {
                fromBasketId: added.basketId,
                toBasketId: finalSnap.lastTarget.id,
                toBasketTitle: finalSnap.lastTarget.title,
                basketCount: finalSnap.lastTarget.count,
                method: itemStatus?.method || movedItem?.bucketMeta?.method || 'rule',
                confidence: itemStatus?.confidence ?? movedItem?.bucketMeta?.confidence ?? null,
                reason: itemStatus?.reason || movedItem?.bucketMeta?.reason || '',
                undoId: finalSnap.undoId || '',
                pending: Boolean(autoRes?.pending),
              },
            })
          }
          notifyHub('clip.add', added.basketId)
          return json({
            ...added,
            autoBucketEnabled,
            ...(autoRes?.pending ? { autoBucketPending: true } : {}),
          })
        }
        if (q.op === 'addFiles') {
          if (!store.config.enabled && !q.force) {
            throw Error('随手剪藏功能当前已关闭，请先在工作台或菜单栏中开启')
          }
          const added = await store.addFiles(q, q.basketId || '')
          const originBasket = store.baskets.find((b) => b.id === added.basketId)
          const addedIds = new Set((added.items || []).map((x) => x.id))
          const fullAddedItems = originBasket ? originBasket.items.filter((x) => addedIds.has(x.id)) : []
          const autoRes = await maybeAutoBucketAfterIngest({
            originBasketId: added.basketId,
            addedItems: fullAddedItems,
            explicitBasketId: Boolean(q.basketId),
            skipAutoBucket: Boolean(q.skipAutoBucket),
            forceAutoBucket: Boolean(q.autoBucket),
            awaitAutoBucket: Boolean(q.awaitAutoBucket),
          })
          const autoBucketEnabled = Boolean(
            store.config.autoBucket?.enabled &&
              store.config.autoBucket?.autoOnIngest !== false &&
              !q.basketId &&
              !q.skipAutoBucket,
          )
          notifyHub('clip.addFiles', added.basketId)
          return json({
            ...(autoRes?.llmApplied?.basket ? autoRes.llmApplied : autoRes?.syncResult?.basket ? autoRes.syncResult : added),
            addedCount: added.addedCount,
            skippedCount: added.skippedCount,
            label: added.label,
            items: added.items,
            warnings: [...(added.warnings || []), ...(autoRes?.syncResult?.warnings || [])],
            autoBucketEnabled,
            ...(autoRes?.pending ? { autoBucketPending: true } : {}),
            root: papers.root,
          })
        }
        if (q.op === 'uploadFiles') {
          if (!store.config.enabled && !q.force) {
            throw Error('随手剪藏功能当前已关闭，请先在工作台或菜单栏中开启')
          }
          const added = await store.uploadFiles(q, q.basketId || '')
          const originBasket = store.baskets.find((b) => b.id === added.basketId)
          const addedIds = new Set((added.items || []).map((x) => x.id))
          const fullAddedItems = originBasket ? originBasket.items.filter((x) => addedIds.has(x.id)) : []
          const autoRes = await maybeAutoBucketAfterIngest({
            originBasketId: added.basketId,
            addedItems: fullAddedItems,
            explicitBasketId: Boolean(q.basketId) && q.autoBucket !== true,
            skipAutoBucket: Boolean(q.skipAutoBucket),
            forceAutoBucket: Boolean(q.autoBucket),
            awaitAutoBucket: Boolean(q.awaitAutoBucket),
          })
          notifyHub('clip.uploadFiles', added.basketId)
          return json({
            ...(autoRes?.llmApplied?.basket ? autoRes.llmApplied : autoRes?.syncResult?.basket ? autoRes.syncResult : added),
            addedCount: added.addedCount,
            skippedCount: added.skippedCount,
            label: added.label,
            items: added.items,
            warnings: [...(added.warnings || []), ...(autoRes?.syncResult?.warnings || [])],
            ...(autoRes?.pending ? { autoBucketPending: true } : {}),
            root: papers.root,
          })
        }
        if (q.op === 'updateItem') {
          return json({ ...(await store.updateItem(q.basketId, q.itemId, q)), root: papers.root })
        }
        if (q.op === 'removeItem') {
          return json({ ...(await store.removeItem(q.basketId, q.itemId)), root: papers.root })
        }
        if (q.op === 'removeItems') {
          return json({ ...(await store.removeItems(q.basketId, q.itemIds)), root: papers.root })
        }
        if (q.op === 'listModels') {
          const catalog = await listBucketModelSources({
            ctx,
            root: papers.root,
            openaiCfg: store.config.autoBucket?.openai || {},
          })
          return json(catalog)
        }
        if (q.op === 'testAutoBucketSource') {
          const mergedAutoCfg = q.autoBucket
            ? sanitizeAutoBucketConfig(q.autoBucket, store.config.autoBucket)
            : store.config.autoBucket
          const result = await testAutoBucketConnection({
            ctx,
            root: papers.root,
            config: mergedAutoCfg,
            fetchImpl,
            llmCallerOverride,
          })
          return json(result)
        }
        if (q.op === 'previewAutoBucket') {
          const basket = store.findBasket(q.basketId)
          const itemIds = Array.isArray(q.itemIds) && q.itemIds.length > 0 ? new Set(q.itemIds) : null
          const targetItems = itemIds ? basket.items.filter((x) => itemIds.has(x.id)) : basket.items
          if (!targetItems.length) throw Error('没有可供分桶的片段')
          const result = await computeBucketPlan({
            ctx,
            root: papers.root,
            config: store.config.autoBucket,
            items: targetItems,
            baskets: store.baskets,
            fromBasketId: basket.id,
            modeOverride: q.mode || '',
            sourceOverride: q.source || '',
            modelOverride: q.model || '',
            fetchImpl,
            llmCallerOverride,
          })
          return json({
            ...result,
            fromBasketId: basket.id,
            fromBasketTitle: store._basketTitle(basket),
            baskets: store._basketSummaries(),
            revision: store.revision,
          })
        }
        if (q.op === 'applyBucketPlan') {
          const applied = await store.applyBucketPlan(q.plan || [], {
            activateLast: Boolean(q.activateLast),
            guardOrigin: Boolean(q.guardOrigin),
          })
          notifyHub('clip.applyBucketPlan', applied.lastTarget?.id || q.basketId || '')
          return json({ ...applied, root: papers.root })
        }
        if (q.op === 'autoBucketStatus') {
          return json({
            status: store.getAutoBucketStatus(q.itemId || ''),
            lastAutoBucket: store._lastAutoBucket,
            activeBasketId: store.activeBasketId,
            baskets: store._basketSummaries(),
            revision: store.revision,
          })
        }
        if (q.op === 'classifyItem') {
          const basket = store.findBasket(q.basketId)
          const item = basket.items.find((x) => x.id === q.itemId)
          if (!item) throw Error('找不到该片段')
          const result = await computeBucketPlan({
            ctx,
            root: papers.root,
            config: store.config.autoBucket,
            items: [item],
            baskets: store.baskets,
            fromBasketId: basket.id,
            modeOverride: q.mode || '',
            sourceOverride: q.source || '',
            modelOverride: q.model || '',
            fetchImpl,
            llmCallerOverride,
          })
          const suggestion = result.plan[0] || null
          if (q.apply && suggestion && suggestion.decision !== 'keep' && !suggestion.unchanged) {
            const applied = await store.applyBucketPlan([suggestion], { activateLast: false, guardOrigin: true })
            const destBasket = store.baskets.find((b) => b.items.some((x) => x.id === item.id)) || basket
            const status = store.setAutoBucketStatus(item.id, {
              state: destBasket.id !== basket.id ? 'moved' : 'kept',
              fromBasketId: basket.id,
              toBasketId: destBasket.id,
              toBasketTitle: store._basketTitle(destBasket),
              basketCount: destBasket.items.length,
              method: suggestion.method || 'llm',
              confidence: typeof suggestion.confidence === 'number' ? suggestion.confidence : null,
              reason: suggestion.reason || '',
              source: suggestion.source || result.generator?.source || '',
              model: suggestion.model || result.generator?.model || '',
              undoId: applied.undoId || '',
            })
            notifyHub('clip.classifyItem', applied.lastTarget?.id || basket.id)
            return json({
              ...applied,
              suggestion,
              status,
              generator: result.generator,
              llmError: result.llmError,
              root: papers.root,
            })
          }
          const status = q.apply
            ? store.setAutoBucketStatus(item.id, {
                state: result.llmError ? 'error' : 'kept',
                fromBasketId: basket.id,
                toBasketId: basket.id,
                toBasketTitle: store._basketTitle(basket),
                basketCount: basket.items.length,
                method: suggestion?.method || 'llm',
                confidence: typeof suggestion?.confidence === 'number' ? suggestion.confidence : null,
                reason: suggestion?.reason || '',
                source: suggestion?.source || result.generator?.source || '',
                model: suggestion?.model || result.generator?.model || '',
                error: result.llmError || '',
              })
            : null
          return json({
            ...store.snapshot(basket.id),
            suggestion,
            ...(status ? { status } : {}),
            generator: result.generator,
            llmError: result.llmError,
          })
        }
        if (q.op === 'undoMove') {
          const undone = await store.undoMove(q.undoId || '')
          notifyHub('clip.undoMove', undone.activeBasketId || '')
          return json({ ...undone, root: papers.root })
        }
        if (q.op === 'updateBasket') {
          const snap = await store.updateBasket(q.basketId, q)
          notifyHub('clip.updateBasket', q.basketId || '')
          return json({ ...snap, root: papers.root })
        }
        if (q.op === 'mergeBaskets') {
          const merged = await store.mergeBaskets(q.sourceBasketId, q.targetBasketId, {
            deleteSource: Boolean(q.deleteSource),
            archiveSource: q.archiveSource !== false,
          })
          notifyHub('clip.mergeBaskets', q.targetBasketId || '')
          return json({ ...merged, root: papers.root })
        }
        if (q.op === 'deleteBasket') {
          const deleted = await store.deleteBasket(q.basketId, {
            moveItemsToBasketId: q.moveItemsToBasketId || '',
          })
          notifyHub('clip.deleteBasket', deleted.activeBasketId || '')
          return json({ ...deleted, root: papers.root })
        }
        if (q.op === 'pruneEmptyBaskets') {
          const pruned = await store.pruneEmptyBaskets()
          notifyHub('clip.pruneEmptyBaskets', pruned.activeBasketId || '')
          return json({ ...pruned, root: papers.root })
        }
        if (q.op === 'reorder') {
          return json({ ...(await store.reorderItems(q.basketId, q.ids)), root: papers.root })
        }
        if (q.op === 'moveItem') {
          const moved = await store.moveItem(q.fromBasketId || q.basketId, q.toBasketId || '', q.itemId, {
            createNew: Boolean(q.createNew),
            newTitle: q.newTitle || '',
            activateTarget: Boolean(q.activateTarget),
            itemIds: Array.isArray(q.itemIds) ? q.itemIds : null,
          })
          notifyHub('clip.moveItem', moved.movedTo?.id || q.basketId || '')
          return json({ ...moved, root: papers.root })
        }
        if (q.op === 'clear') {
          return json({ ...(await store.clearBasket(q.basketId)), root: papers.root })
        }
        if (q.op === 'setOptions') {
          return json({ ...(await store.setOptions(q.basketId, q)), root: papers.root })
        }
        if (q.op === 'newBasket') {
          return json({
            ...(await store.newBasket({
              archiveCurrent: q.archiveCurrent !== false,
              force: Boolean(q.force),
              title: q.title || '',
              description: q.description || '',
              keywords: q.keywords,
              target: q.target || '',
              group: q.group || '',
              status: q.status || 'active',
            })),
            root: papers.root,
          })
        }
        if (q.op === 'selectBasket') {
          const snap = await store.selectBasket(q.basketId)
          notifyHub('clip.selectBasket', snap.activeBasketId || q.basketId || '')
          return json({ ...snap, root: papers.root })
        }
        if (q.op === 'searchNotes') {
          const items = await searchDestinationNotes({
            root: papers.root,
            journals,
            notesStorage,
            target: q.target || 'notes',
            query: q.query || '',
            limit: q.limit || 25,
          })
          return json({ items })
        }
        if (q.op === 'readNote') {
          const note = await readDestinationNote({
            root: papers.root,
            journals,
            notesStorage,
            target: q.target,
            id: q.id,
            offset: q.offset || 0,
          })
          return json({ note })
        }
        if (q.op === 'basketForNote') {
          return json(
            store.findBasketForNote({
              target: q.target || '',
              id: q.id || '',
              sourceBasketId: q.sourceBasketId || '',
            }),
          )
        }
        if (q.op === 'notesForBasket') {
          const basket = store.findBasket(q.basketId)
          return json({
            basket: {
              id: basket.id,
              title: basket.title || '',
              status: basket.status || 'active',
              count: basket.items?.length || 0,
            },
            notes: (basket.savedLinks || []).map((link) => ({ ...link, basketId: basket.id })),
          })
        }
        if (q.op === 'quickSave') {
          const basket = store.findBasket(q.basketId)
          if (!basket.items.length) throw Error('当前收集篮为空，请先收集至少一条片段')
          const target = q.target || (basket.target === 'auto' ? 'notes' : basket.target)
          const mode = q.mode || 'create'
          const group = q.group || basket.group || store.config.defaultGroup
          const body =
            typeof q.body === 'string' && q.body.trim()
              ? q.body.trim()
              : formatClipsAsMarkdown(basket, {
                  userNote: q.userNote || '',
                  preserveSourceMeta: store.config.preserveSourceMeta,
                })
          const receipt = await commitDestinationNote({
            root: papers.root,
            journals,
            notesStorage,
            chatSessionId: basket.chatSessionId,
            basket,
            target,
            mode,
            group,
            targetId: q.targetId || '',
            title: q.title || basket.title || '',
            body,
            noteType: q.noteType || 'discussion',
            topics: q.topics || [],
            tags: q.tags || [],
            summary: q.summary || '',
            requestId: q.requestId || '',
            addFrontmatterIfMissing: mode === 'create',
          })
          const snap = await store.recordSave(basket.id, receipt)
          notifyHub('clip.save_note', receipt.id || basket.id, receipt.target)
          return json({ ...snap, receipt, basketId: basket.id, root: papers.root })
        }
        if (q.op === 'saveProposal') {
          const basket = store.findBasket(q.basketId)
          const proposal = basket.proposal
          if (!proposal) throw Error('没有待审阅的草稿')
          if (q.proposalId && proposal.id !== q.proposalId) throw Error('草稿已更新，请重新核对')
          const target = q.target || proposal.target || 'notes'
          const mode = q.mode || proposal.mode || 'create'
          const receipt = await commitDestinationNote({
            root: papers.root,
            journals,
            notesStorage,
            chatSessionId: basket.chatSessionId,
            basket,
            target,
            mode,
            group: q.group || proposal.group || basket.group,
            targetId: q.targetId ?? proposal.targetId ?? '',
            expectedRevision: q.expectedRevision ?? proposal.baseRevision ?? null,
            title: q.title ?? proposal.title ?? '',
            body: q.body ?? proposal.body ?? '',
            noteType: q.noteType || proposal.noteType || 'discussion',
            topics: q.topics || proposal.topics || [],
            tags: q.tags || proposal.tags || [],
            summary: q.summary || proposal.summary || '',
            requestId: proposal.id,
            addFrontmatterIfMissing: mode === 'create',
          })
          const snap = await store.recordSave(basket.id, receipt)
          notifyHub('clip.save_note', receipt.id || basket.id, receipt.target)
          return json({ ...snap, receipt, basketId: basket.id, root: papers.root })
        }
        if (q.op === 'dismissProposal') {
          return json({ ...(await store.dismissProposal(q.basketId, q.proposalId)), root: papers.root })
        }
        throw Error('未知剪藏操作')
      } catch (e) {
        return json({ error: e.message }, 400)
      }
    },
  })

  ctx.connection.fetch.register({
    path: '/api/siling.clip.attachment',
    methods: ['GET'],
    async fetch(request) {
      try {
        await store.ensureLoaded()
        const url = new URL(request.url)
        const basketId = url.searchParams.get('basketId') || ''
        const itemId = url.searchParams.get('itemId') || ''
        if (!basketId || !itemId) {
          return new Response('Missing basketId or itemId', { status: 400 })
        }
        const entry = store.findAttachmentFile(basketId, itemId)
        if (!entry) {
          return new Response('Attachment not found', { status: 404 })
        }
        const data = await readFile(entry.storedPath)
        return new Response(data, {
          status: 200,
          headers: {
            'Content-Type': entry.mimeType,
            'Cache-Control': 'private, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
          },
        })
      } catch {
        return new Response('Attachment unavailable', { status: 404 })
      }
    },
  })

  const notifyHub = (action, entityId = '', targetModule = '') => {
    const hub = ctx.get?.('agentHub') || ctx.agentHub
    hub?.notifyWorkspaceUpdated?.({ workspace: 'library', module: 'clip', action, entityId })
    if (targetModule === 'notes' || targetModule === 'journal') {
      hub?.notifyWorkspaceUpdated?.({ workspace: 'library', module: targetModule, action, entityId })
    }
  }

  function buildBasketContextPayload(basket, { compact = false } = {}) {
    const prune = (obj) => {
      const out = {}
      for (const [k, v] of Object.entries(obj || {})) {
        if (v === '' || v === null || v === undefined || v === false) continue
        if (Array.isArray(v) && v.length === 0) continue
        out[k] = v
      }
      return out
    }
    const maxItems = compact ? 10 : basket.items.length
    const perItemMdCap = compact ? 700 : Infinity
    let mdBudget = compact ? 3600 : Infinity
    let truncatedAny = false
    const clips = basket.items.slice(0, maxItems).map((item, index) => {
      const rawMd = String(item.markdown || '')
      let mdOut = rawMd
      let mdTruncated = false
      if (compact && rawMd.length > 0) {
        const allow = Math.max(0, Math.min(perItemMdCap, mdBudget))
        if (rawMd.length > allow) {
          mdOut = allow > 0 ? rawMd.slice(0, allow) + '…' : ''
          mdTruncated = true
          truncatedAny = true
        }
        mdBudget = Math.max(0, mdBudget - mdOut.length)
      }
      return prune({
        index: index + 1,
        id: item.id,
        source: item.source && Object.keys(item.source).length ? prune(item.source) : undefined,
        ...(item.attachment
          ? {
              attachment: prune({
                kind: item.attachment.kind,
                fileName: item.attachment.fileName,
                ext: item.attachment.ext,
                sizeBytes: item.attachment.sizeBytes,
                pages: item.attachment.pages ?? null,
                originalPath: item.attachment.originalPath || '',
                storedPath: item.attachment.storedPath || '',
                lineStart: item.attachment.lineStart ?? null,
                lineEnd: item.attachment.lineEnd ?? null,
                lineRange: item.attachment.lineRange || '',
                truncated: Boolean(item.attachment.truncated),
              }),
            }
          : {}),
        features: Array.isArray(item.features) && item.features.length ? item.features : undefined,
        note: item.note || '',
        createdAt: compact ? '' : item.createdAt,
        markdown: mdOut,
        ...(mdTruncated ? { markdownTruncated: true, fullLength: rawMd.length } : {}),
      })
    })
    const out = prune({
      basketId: basket.id,
      title: basket.title || '',
      preferredTarget: basket.target,
      preferredGroup: basket.group,
      clipCount: basket.items.length,
      clips,
      ...(basket.items.length > maxItems ? { omittedClips: basket.items.length - maxItems } : {}),
      ...(truncatedAny || basket.items.length > maxItems ? { fullContextHint: '调用 clip.context 获取完整片段原文' } : {}),
      pendingProposal: basket.proposal
        ? prune({
            id: basket.proposal.id,
            mode: basket.proposal.mode,
            target: basket.proposal.target,
            targetId: basket.proposal.targetId,
            title: basket.proposal.title,
          })
        : null,
      savedLinks: basket.savedLinks?.slice(0, 5) || [],
    })
    return out
  }

  async function resolveBasketForAction(args = {}, sessionId = '') {
    await store.ensureLoaded()
    if (args.basketId) return store.findBasket(args.basketId)
    return (sessionId ? store.findBasketByChat(sessionId) : null) || store.activeBasket()
  }

  async function executeClipToolAction(args = {}, { sessionId = '' } = {}) {
    const basket = await resolveBasketForAction(args, sessionId)

    if (args.action === 'context') {
      return {
        basketId: basket.id,
        title: basket.title || '',
        preferredTarget: basket.target,
        preferredGroup: basket.group,
        items: basket.items,
        proposal: basket.proposal,
        savedLinks: basket.savedLinks?.slice(0, 10) || [],
        baskets: store.snapshot(basket.id).baskets,
      }
    }
    if (args.action === 'search_notes') {
      const target = args.target || (basket.target === 'auto' ? 'all' : basket.target)
      const items = await searchDestinationNotes({
        root: papers.root,
        journals,
        notesStorage,
        target,
        query: args.query || '',
        limit: 25,
      })
      return { target, count: items.length, items }
    }
    if (args.action === 'read_note') {
      if (!args.id) throw Error('read_note 需要指定目标笔记 id')
      const target =
        args.target && args.target !== 'all'
          ? args.target
          : basket.target === 'auto'
            ? 'notes'
            : basket.target
      const note = await readDestinationNote({
        root: papers.root,
        journals,
        notesStorage,
        target,
        id: args.id,
        offset: args.offset || 0,
      })
      return {
        target: note.target,
        id: note.id,
        title: note.title,
        revision: note.revision,
        total: note.total,
        text: note.body,
      }
    }
    if (args.action === 'manage_basket') {
      let snap = null
      if (args.itemId && typeof args.note === 'string') {
        snap = await store.updateItem(basket.id, args.itemId, { note: args.note })
      }
      if (
        args.target ||
        args.group ||
        typeof args.title === 'string' ||
        typeof args.description === 'string' ||
        args.keywords !== undefined ||
        args.status === 'active' ||
        args.status === 'archived'
      ) {
        snap = await store.updateBasket(basket.id, {
          ...(args.target ? { target: args.target } : {}),
          ...(args.group ? { group: args.group } : {}),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...(args.keywords !== undefined ? { keywords: args.keywords } : {}),
          ...(args.status ? { status: args.status } : {}),
        })
      }
      if (!snap) throw Error('manage_basket 请指定 target / group / title / description / keywords / status 或 itemId + note')
      notifyHub('clip.manage_basket', basket.id)
      return {
        status: '已更新收集篮设置',
        basketId: snap.basket.id,
        target: snap.basket.target,
        group: snap.basket.group,
        title: snap.basket.title,
        description: snap.basket.description || '',
        keywords: snap.basket.keywords || [],
        basketStatus: snap.basket.status,
      }
    }
    if (args.action === 'auto_bucket') {
      const idSet = Array.isArray(args.itemIds) && args.itemIds.length > 0 ? new Set(args.itemIds) : null
      const targetItems = idSet ? basket.items.filter((x) => idSet.has(x.id)) : basket.items
      if (!targetItems.length) throw Error('没有可供分桶的片段')
      const computed = await computeBucketPlan({
        ctx,
        root: papers.root,
        config: store.config.autoBucket,
        items: targetItems,
        baskets: store.baskets,
        fromBasketId: basket.id,
        modeOverride: args.mode || '',
        sourceOverride: args.source || '',
        modelOverride: args.model || '',
        fetchImpl,
        llmCallerOverride,
      })
      if (args.dryRun === false) {
        const applied = await store.applyBucketPlan(
          computed.plan.filter((p) => p.decision !== 'keep' && !p.unchanged),
          { activateLast: false, guardOrigin: true },
        )
        notifyHub('clip.auto_bucket', applied.lastTarget?.id || basket.id)
        return {
          status: '已执行自动分桶',
          movedCount: applied.movedCount,
          createdCount: applied.createdCount,
          createdBaskets: applied.createdBaskets,
          undoId: applied.undoId,
          warnings: applied.warnings,
          generator: computed.generator,
          plan: computed.plan,
          llmError: computed.llmError,
        }
      }
      return {
        status: '预览完成（未改动数据，传 dryRun: false 执行）',
        generator: computed.generator,
        llmError: computed.llmError,
        plan: computed.plan,
        baskets: store._basketSummaries(),
      }
    }
    if (args.action === 'move_items') {
      const moved = await store.moveItem(args.fromBasketId || basket.id, args.toBasketId || '', args.itemId || '', {
        createNew: Boolean(args.createNew),
        newTitle: args.newTitle || '',
        activateTarget: Boolean(args.activateTarget),
        itemIds: Array.isArray(args.itemIds) ? args.itemIds : null,
      })
      notifyHub('clip.move_items', moved.movedTo?.id || basket.id)
      return {
        status: '已移动片段',
        movedCount: moved.movedCount,
        movedTo: moved.movedTo,
        undoId: moved.undoId || '',
      }
    }
    if (args.action === 'merge_baskets') {
      const merged = await store.mergeBaskets(args.sourceBasketId || basket.id, args.targetBasketId, {
        deleteSource: Boolean(args.deleteSource),
        archiveSource: true,
      })
      notifyHub('clip.merge_baskets', args.targetBasketId)
      return {
        status: '已合并收集篮',
        mergedCount: merged.mergedCount,
        targetTitle: merged.targetTitle,
        deletedSource: merged.deletedSource,
        undoId: merged.undoId || '',
      }
    }
    if (args.action === 'save_note') {
      const body = String(args.body || '').trim()
      if (!body || body.length > 200_000) throw Error('笔记正文为空或超出长度限制')
      if (args.mode && args.mode !== 'create') {
        throw Error('修改或追加已有笔记必须使用 propose 提交界面 Diff 审阅，save_note 仅用于直接创建新笔记')
      }
      const target =
        args.target && args.target !== 'all'
          ? args.target
          : basket.target === 'auto'
            ? 'notes'
            : basket.target
      const group = CLIP_GROUPS.includes(args.group) ? args.group : basket.group || store.config.defaultGroup
      const title = String(args.title || '').trim() || basket.title || `剪藏整理-${todayStr()}`
      const receipt = await commitDestinationNote({
        root: papers.root,
        journals,
        notesStorage,
        chatSessionId: basket.chatSessionId,
        basket,
        target,
        mode: 'create',
        group,
        title,
        body,
        noteType: RESEARCH_NOTE_TYPES.includes(args.noteType) ? args.noteType : 'discussion',
        topics: Array.isArray(args.topics) ? args.topics.slice(0, 12) : [],
        tags: Array.isArray(args.tags) ? args.tags.slice(0, 16) : [],
        summary: String(args.summary || '').trim().slice(0, 400),
        requestId: 'clip-save-' + randomUUID(),
        addFrontmatterIfMissing: true,
      })
      await store._serialize(async () => {
        await store.ensureLoaded()
        const b = store.findBasket(basket.id)
        b.savedLinks = [receipt, ...(b.savedLinks || [])].slice(0, 20)
        b.updatedAt = nowIso()
        if (args.archiveBasket === true && b.items.length > 0) {
          b.status = 'archived'
          const fresh = createEmptyBasket(store.config)
          store.baskets.unshift(fresh)
          if (store.baskets.length > MAX_BASKETS) store.baskets.length = MAX_BASKETS
          store.activeBasketId = fresh.id
        }
        await store._persistState()
      })
      notifyHub('clip.save_note', receipt.id || basket.id, receipt.target)
      return {
        status: '已直接保存到工作区',
        receipt,
      }
    }
    if (args.action === 'propose') {
      const body = String(args.body || '').trim()
      if (!body || body.length > 200_000) throw Error('提案正文为空或超出长度限制')
      const mode = args.mode || 'create'
      const target =
        args.target && args.target !== 'all'
          ? args.target
          : basket.target === 'auto'
            ? 'notes'
            : basket.target
      let baseBody = ''
      let baseRevision = null
      let targetTitle = args.title?.trim() || ''
      if (mode !== 'create') {
        if (!args.targetId) throw Error('append/update 提案必须指定 targetId')
        const existing = await readDestinationNote({
          root: papers.root,
          journals,
          notesStorage,
          target,
          id: args.targetId,
        })
        baseBody = existing.fullBody
        baseRevision = existing.revision
        if (!targetTitle) targetTitle = existing.title
      }
      const proposal = {
        id: 'clip-proposal-' + randomUUID(),
        mode,
        target,
        group: CLIP_GROUPS.includes(args.group) ? args.group : basket.group || store.config.defaultGroup,
        targetId: args.targetId || '',
        title: targetTitle || `AI讨论整理-${todayStr()}`,
        body,
        baseBody,
        baseRevision,
        noteType: RESEARCH_NOTE_TYPES.includes(args.noteType) ? args.noteType : 'discussion',
        topics: Array.isArray(args.topics) ? args.topics.slice(0, 12) : [],
        tags: Array.isArray(args.tags) ? args.tags.slice(0, 16) : [],
        summary: String(args.summary || '').trim().slice(0, 400),
        reason: String(args.reason || '').trim().slice(0, 400),
        createdAt: nowIso(),
      }
      await store.setProposal(basket.id, proposal)
      notifyHub('clip.propose', basket.id)
      return {
        status: '待界面审阅',
        proposalId: proposal.id,
        target: proposal.target,
        mode: proposal.mode,
        title: proposal.title,
        targetId: proposal.targetId,
      }
    }
    throw Error('未知操作')
  }

  async function getBridgeContext({ entityId = '', sessionId = '', extra = {} } = {}) {
    await store.ensureLoaded()
    const basket =
      (entityId ? store.baskets.find((b) => b.id === entityId) : null) ||
      (sessionId ? store.findBasketByChat(sessionId) : null) ||
      store.activeBasket()
    const guide = prompts ? prompts.getTextSyncFallback('clip.chat') : getDefaultPromptText('clip.chat')
    const payload = buildBasketContextPayload(basket, { compact: Boolean(extra?.promptCompact) })
    return {
      promptGuide: guide,
      summaryText: JSON.stringify(payload),
      bridgeSessionId: basket.chatSessionId || sessionId || '',
    }
  }

  ctx.systemPrompt.context({
    name: 'siling:clip',
    order: 129,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      const session = agent?.session
      if (!belongs(session) || !CLIP_SESSION_RE.test(session.id)) return ''
      const basket = store.findBasketByChat(session.id) || (store.loaded ? store.activeBasket() : null)
      if (!basket) return ''
      const guide = prompts ? prompts.getTextSyncFallback('clip.chat') : getDefaultPromptText('clip.chat')
      const payload = buildBasketContextPayload(basket)
      return guide + '\n' + JSON.stringify(payload)
    },
  })

  ctx.tools.register({
    name: 'siling_clip',
    description:
      'Read the clip basket, manage basket metadata/bucketing (manage_basket, auto_bucket, move_items, merge_baskets), search/read notes across notes, journal and research-notes, propose a new or revised note for GUI Diff review (propose), or directly create and place a new note in the target notebook (save_note, create-only) when explicitly requested by the user.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'context',
            'search_notes',
            'read_note',
            'propose',
            'save_note',
            'manage_basket',
            'auto_bucket',
            'move_items',
            'merge_baskets',
          ],
        },
        basketId: { type: 'string' },
        fromBasketId: { type: 'string' },
        toBasketId: { type: 'string' },
        sourceBasketId: { type: 'string' },
        targetBasketId: { type: 'string' },
        itemId: { type: 'string' },
        itemIds: { type: 'array', items: { type: 'string' } },
        createNew: { type: 'boolean' },
        newTitle: { type: 'string' },
        activateTarget: { type: 'boolean' },
        deleteSource: { type: 'boolean' },
        description: { type: 'string' },
        keywords: { type: 'array', items: { type: 'string' } },
        status: { type: 'string', enum: ['active', 'archived'] },
        dryRun: { type: 'boolean' },
        source: { type: 'string', enum: ['dsh', 'openai-compat', 'agent-hub'] },
        model: { type: 'string' },
        note: { type: 'string' },
        target: { type: 'string', enum: ['notes', 'journal', 'research-notes', 'all', 'auto'] },
        query: { type: 'string' },
        id: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        mode: { type: 'string', enum: ['create', 'append', 'update', 'rules-first', 'llm', 'rules-only'] },
        group: { type: 'string', enum: CLIP_GROUPS },
        targetId: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        noteType: { type: 'string', enum: RESEARCH_NOTE_TYPES },
        topics: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        summary: { type: 'string' },
        reason: { type: 'string' },
        archiveBasket: { type: 'boolean' },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, { agent }) {
      if (!belongs(agent?.session)) throw Error('此工具仅供 Library 工作目录中的会话使用')
      const res = await executeClipToolAction(args, { sessionId: agent.session.id })
      return JSON.stringify(res)
    },
  })

  return { store, executeAction: executeClipToolAction, getBridgeContext }
}
