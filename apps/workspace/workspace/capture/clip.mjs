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
}

const MAX_BASKETS = 30
const MAX_ITEMS_PER_BASKET = 60
const MAX_CLIP_CHARS = 120_000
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

function sanitizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_CLIP_CONFIG.enabled,
    defaultTarget: CLIP_TARGETS.includes(src.defaultTarget) ? src.defaultTarget : DEFAULT_CLIP_CONFIG.defaultTarget,
    defaultGroup: CLIP_GROUPS.includes(src.defaultGroup) ? src.defaultGroup : DEFAULT_CLIP_CONFIG.defaultGroup,
    agentEnabled: typeof src.agentEnabled === 'boolean' ? src.agentEnabled : DEFAULT_CLIP_CONFIG.agentEnabled,
    autoClearAfterSave:
      typeof src.autoClearAfterSave === 'boolean' ? src.autoClearAfterSave : DEFAULT_CLIP_CONFIG.autoClearAfterSave,
    preserveSourceMeta:
      typeof src.preserveSourceMeta === 'boolean' ? src.preserveSourceMeta : DEFAULT_CLIP_CONFIG.preserveSourceMeta,
  }
}

function createEmptyBasket(config) {
  const ts = nowIso()
  return {
    id: 'clip-basket-' + randomUUID(),
    title: '',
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
    this.config = { ...DEFAULT_CLIP_CONFIG }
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
        if (state && Array.isArray(state.baskets) && state.baskets.length > 0) {
          this.baskets = state.baskets.slice(0, MAX_BASKETS)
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
    return {
      revision: this.revision,
      config: { ...this.config },
      activeBasketId: this.activeBasketId,
      basket: current,
      baskets: this._basketSummaries(),
    }
  }

  updateConfig(patch) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const prevDefaultTarget = this.config.defaultTarget
      const prevDefaultGroup = this.config.defaultGroup
      this.config = sanitizeConfig({ ...this.config, ...(patch || {}) })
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
      for (const item of matchedItems) {
        if (item.attachment?.storedPath && typeof item.attachment.storedPath === 'string') {
          const resolvedStored = resolve(item.attachment.storedPath)
          const resolvedBase = resolve(this.attachmentsDir)
          if (resolvedStored.startsWith(resolvedBase + '/')) {
            const destDir = join(this.attachmentsDir, toBasket.id)
            const destPath = join(destDir, basename(resolvedStored))
            if (destPath !== resolvedStored) {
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
          }
        }
        toBasket.items.push(item)
      }

      const ts = nowIso()
      fromBasket.updatedAt = ts
      toBasket.updatedAt = ts
      if (toBasket.status === 'archived') toBasket.status = 'active'
      if (activateTarget) this.activeBasketId = toBasket.id
      await this._persistState()

      return {
        ...this.snapshot(activateTarget ? toBasket.id : fromBasket.id),
        movedCount: matchedItems.length,
        movedTo: {
          id: toBasket.id,
          title: this._basketTitle(toBasket),
          count: toBasket.items.length,
          createdNew: Boolean(createNew),
        },
      }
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
      basket.updatedAt = nowIso()
      await this._persistState()
      return this.snapshot(basket.id)
    })
  }

  newBasket({ archiveCurrent = true } = {}) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const current = this.activeBasket()
      if (archiveCurrent && current.items.length > 0) {
        current.status = 'archived'
        current.updatedAt = nowIso()
      } else if (current.items.length === 0 && !current.proposal) {
        // Reuse existing empty basket
        return this.snapshot(current.id)
      }
      const fresh = createEmptyBasket(this.config)
      this.baskets.unshift(fresh)
      if (this.baskets.length > MAX_BASKETS) this.baskets.length = MAX_BASKETS
      this.activeBasketId = fresh.id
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

  recordSave(basketId, receipt) {
    return this._serialize(async () => {
      await this.ensureLoaded()
      const basket = this.findBasket(basketId)
      basket.savedLinks = [receipt, ...(basket.savedLinks || [])].slice(0, 20)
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
  const sources = [...new Set(basket.items.map((x) => x.source?.label).filter(Boolean))]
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
    `retrieval_summary: ${JSON.stringify(extra.summary || `来自 ${sources.join('、') || 'AI 对话'} 的 ${basket.items.length} 条讨论摘录整理。`)}`,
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
        origin: { channel: 'dsh-quick-clip', capture: 'reviewed_clip_basket' },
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
  const store = new ClipStore(papers.root, { storageDir: options.storageDir })
  let focusSeq = 0
  const json = (data, status = 200) =>
    Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })

  function authorize(session) {
    if (session === 'native-clipper' || session === 'quick-chat') return session
    return scope(session)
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
          notifyHub('clip.add', added.basketId)
          return json(added)
        }
        if (q.op === 'addFiles') {
          if (!store.config.enabled && !q.force) {
            throw Error('随手剪藏功能当前已关闭，请先在工作台或菜单栏中开启')
          }
          const added = await store.addFiles(q, q.basketId || '')
          notifyHub('clip.addFiles', added.basketId)
          return json({ ...added, root: papers.root })
        }
        if (q.op === 'uploadFiles') {
          if (!store.config.enabled && !q.force) {
            throw Error('随手剪藏功能当前已关闭，请先在工作台或菜单栏中开启')
          }
          const added = await store.uploadFiles(q, q.basketId || '')
          notifyHub('clip.uploadFiles', added.basketId)
          return json({ ...added, root: papers.root })
        }
        if (q.op === 'updateItem') {
          return json({ ...(await store.updateItem(q.basketId, q.itemId, q)), root: papers.root })
        }
        if (q.op === 'removeItem') {
          return json({ ...(await store.removeItem(q.basketId, q.itemId)), root: papers.root })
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
          return json({ ...(await store.newBasket({ archiveCurrent: q.archiveCurrent !== false })), root: papers.root })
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
          return json({ ...snap, receipt, root: papers.root })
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
          return json({ ...snap, receipt, root: papers.root })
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
      if (args.target || args.group || typeof args.title === 'string') {
        snap = await store.setOptions(basket.id, {
          ...(args.target ? { target: args.target } : {}),
          ...(args.group ? { group: args.group } : {}),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
        })
      }
      if (!snap) throw Error('manage_basket 请指定 target / group / title 或 itemId + note')
      notifyHub('clip.manage_basket', basket.id)
      return {
        status: '已更新收集篮设置',
        basketId: snap.basket.id,
        target: snap.basket.target,
        group: snap.basket.group,
        title: snap.basket.title,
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
      'Read the clip basket, manage basket metadata, search/read notes across notes, journal and research-notes, propose a new or revised note for GUI Diff review (propose), or directly create and place a new note in the target notebook (save_note, create-only) when explicitly requested by the user.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['context', 'search_notes', 'read_note', 'propose', 'save_note', 'manage_basket'] },
        basketId: { type: 'string' },
        itemId: { type: 'string' },
        note: { type: 'string' },
        target: { type: 'string', enum: ['notes', 'journal', 'research-notes', 'all', 'auto'] },
        query: { type: 'string' },
        id: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        mode: { type: 'string', enum: ['create', 'append', 'update'] },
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
