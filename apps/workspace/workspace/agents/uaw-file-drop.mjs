/**
 * Shared File Drag-and-Drop & Attachment Validation Helpers for Unified Agent Workspace.
 *
 * Pure JS (no React/DOM assumptions) so both browser/WKWebView components
 * (`UnifiedAgentWorkspace`, `ChatSessionView`, `QuickChatView`, `UawComposer`)
 * and Node unit tests can share identical behavior.
 */

export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024
export const MAX_ATTACHMENTS_PER_MESSAGE = 24
export const MAX_FILES_PER_BATCH = 12

const HANDLED_DROP_FLAG = '__silingUawFileDropHandled'

/**
 * Returns true when a DragEvent's DataTransfer carries external files
 * (and false for internal DOM drags such as sidebar session/project reordering
 * or plain text selection drags).
 */
export function hasDraggedFiles(dataTransfer) {
  if (!dataTransfer) return false
  try {
    const types = Array.from(dataTransfer.types || [])
    if (types.includes('Files') || types.includes('application/x-moz-file')) {
      return true
    }
    const items = Array.from(dataTransfer.items || [])
    if (items.some((item) => item && item.kind === 'file')) {
      return true
    }
    if (dataTransfer.files && dataTransfer.files.length > 0) {
      return true
    }
  } catch {
    // Ignore restricted DataTransfer access errors
  }
  return false
}

/**
 * Extract regular File objects from a drop event's DataTransfer while filtering
 * out dropped folders (via `webkitGetAsEntry().isDirectory` when available).
 */
export function extractDroppedFiles(dataTransfer) {
  const files = []
  let skippedDirectoryCount = 0
  if (!dataTransfer) return { files, skippedDirectoryCount }

  let usedItems = false
  try {
    const items = Array.from(dataTransfer.items || [])
    if (items.length > 0) {
      for (const item of items) {
        if (!item || item.kind !== 'file') continue
        usedItems = true
        let entry = null
        if (typeof item.webkitGetAsEntry === 'function') {
          try {
            entry = item.webkitGetAsEntry()
          } catch {
            entry = null
          }
        }
        if (entry?.isDirectory) {
          skippedDirectoryCount += 1
          continue
        }
        if (typeof item.getAsFile === 'function') {
          const f = item.getAsFile()
          if (f) files.push(f)
        }
      }
    }
  } catch {
    // Fall back to dataTransfer.files below
  }

  if (!usedItems && dataTransfer.files && dataTransfer.files.length > 0) {
    for (const f of Array.from(dataTransfer.files)) {
      if (f) files.push(f)
    }
  }

  return { files, skippedDirectoryCount }
}

/**
 * Format byte size into a concise human-readable label for chips & error text.
 */
export function formatFileSize(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n >= 100 * 1024 ? 0 : 1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Validate a batch of candidate File objects against per-file size, per-batch count,
 * and per-message total attachment limits.
 */
export function validateFilesForUpload(
  candidateFiles,
  {
    existingCount = 0,
    skippedDirectoryCount = 0,
    maxTotal = MAX_ATTACHMENTS_PER_MESSAGE,
    maxBatch = MAX_FILES_PER_BATCH,
    maxBytes = MAX_ATTACHMENT_BYTES,
  } = {},
) {
  const list = Array.from(candidateFiles || []).filter(Boolean)
  const warnings = []
  const maxMb = Math.round(maxBytes / (1024 * 1024))

  if (skippedDirectoryCount > 0) {
    if (list.length === 0) {
      warnings.push('暂不支持直接拖入文件夹，请拖入具体文件')
      return { accepted: [], warnings }
    }
    warnings.push(`已跳过 ${skippedDirectoryCount} 个文件夹（暂不支持直接拖入文件夹）`)
  }

  const remaining = Math.max(0, maxTotal - Math.max(0, Number(existingCount) || 0))
  if (list.length > 0 && remaining === 0) {
    warnings.push(`单条消息最多支持 ${maxTotal} 个附件，请先移除部分附件`)
    return { accepted: [], warnings }
  }

  const sizeOk = []
  for (const file of list) {
    const size = typeof file.size === 'number' ? file.size : 0
    if (size > maxBytes) {
      const label = file.name || '未命名文件'
      warnings.push(`「${label}」超过 ${maxMb} MB 附件上限`)
      continue
    }
    sizeOk.push(file)
  }

  const limit = Math.min(maxBatch, remaining)
  const accepted = sizeOk.slice(0, limit)
  const overflow = sizeOk.length - accepted.length
  if (overflow > 0) {
    if (remaining < maxBatch) {
      warnings.push(`单条消息最多支持 ${maxTotal} 个附件，已跳过超出上限的 ${overflow} 个文件`)
    } else {
      warnings.push(`单次最多添加 ${maxBatch} 个附件，已跳过其余 ${overflow} 个文件`)
    }
  }

  return { accepted, warnings }
}

/**
 * Coordinate nested drop zones (e.g. `UawComposer` inside `UnifiedAgentWorkspace`)
 * without calling `stopPropagation()` on the inner drop, so ancestor drag overlays
 * always clear cleanly while the file batch is only uploaded once.
 */
export function markFileDropHandled(event) {
  const target = event?.nativeEvent || event
  if (!target || typeof target !== 'object') return
  try {
    target[HANDLED_DROP_FLAG] = true
  } catch {
    // Ignore frozen event objects
  }
}

export function isFileDropHandled(event) {
  const target = event?.nativeEvent || event
  if (!target || typeof target !== 'object') return false
  return Boolean(target[HANDLED_DROP_FLAG] || event?.[HANDLED_DROP_FLAG])
}
