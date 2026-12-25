/**
 * Shared File Drag-and-Drop Hook & Visual Overlay for Unified Agent Workspace,
 * AgentChatWindowPlugin, and QuickChatView.
 *
 * Safely ignores internal DOM drags (such as sidebar session/project reordering
 * or text selections), prevents accidental browser / macOS WKWebView navigation
 * to `file://...`, and resets reliably on drop, drag leave, Escape, or blur.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  extractDroppedFiles,
  hasDraggedFiles,
  isFileDropHandled,
  markFileDropHandled,
} from './uaw-file-drop.mjs'
import { PaperclipIcon } from './uaw-icons.jsx'

function hasBlockingModal(containerEl) {
  if (typeof document === 'undefined') return false
  try {
    const modals = document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"]')
    if (!modals.length) return false
    for (const modal of modals) {
      // Allow drop zones that live *inside* the active modal, block zones behind/around it
      if (!containerEl || !modal.contains(containerEl)) {
        return true
      }
    }
  } catch {
    // Ignore DOM selector errors
  }
  return false
}

export function useFileDropZone({
  enabled = true,
  preventNavigation = true,
  stopPropagation = false,
  unsupportedReason = '',
  onDropFiles,
} = {}) {
  const [isDragActive, setIsDragActive] = useState(false)
  const dragDepthRef = useRef(0)
  const activeRef = useRef(false)
  activeRef.current = isDragActive

  const optsRef = useRef({ enabled, preventNavigation, stopPropagation, unsupportedReason, onDropFiles })
  optsRef.current = { enabled, preventNavigation, stopPropagation, unsupportedReason, onDropFiles }

  const clearDrag = useCallback(() => {
    dragDepthRef.current = 0
    if (activeRef.current) {
      activeRef.current = false
      setIsDragActive(false)
    }
  }, [])

  // Immediately clear overlay if the drop zone is disabled or deactivated (e.g. switching tabs)
  useEffect(() => {
    if (!enabled && !unsupportedReason) {
      clearDrag()
    }
  }, [enabled, unsupportedReason, clearDrag])

  // Global safety reset while dragging so overlays can never get stuck on WebKit/Chromium
  useEffect(() => {
    if (!isDragActive || typeof window === 'undefined') return undefined
    const onKeyDown = (e) => {
      if (e.key === 'Escape') clearDrag()
    }
    window.addEventListener('dragend', clearDrag)
    window.addEventListener('blur', clearDrag)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('dragend', clearDrag)
      window.removeEventListener('blur', clearDrag)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [isDragActive, clearDrag])

  const onDragEnter = useCallback((e) => {
    const { enabled: isEnabled, preventNavigation: preventNav, stopPropagation: stopProp, unsupportedReason: reason } =
      optsRef.current
    if (!hasDraggedFiles(e.dataTransfer)) return
    if (hasBlockingModal(e.currentTarget)) return
    if (preventNav || isEnabled || reason) {
      e.preventDefault()
      if (stopProp) e.stopPropagation()
    }
    if (!isEnabled && !reason) return
    dragDepthRef.current += 1
    if (!activeRef.current) {
      activeRef.current = true
      setIsDragActive(true)
    }
  }, [])

  const onDragOver = useCallback((e) => {
    const { enabled: isEnabled, preventNavigation: preventNav, stopPropagation: stopProp, unsupportedReason: reason } =
      optsRef.current
    if (!hasDraggedFiles(e.dataTransfer)) return
    if (hasBlockingModal(e.currentTarget)) return
    if (preventNav || isEnabled || reason) {
      e.preventDefault()
      if (stopProp) e.stopPropagation()
    }
    if (e.dataTransfer) {
      try {
        e.dataTransfer.dropEffect = isEnabled ? 'copy' : 'none'
      } catch {
        // Some synthetic or restricted DataTransfer objects disallow writing dropEffect
      }
    }
    if (!isEnabled && !reason) return
    if (!activeRef.current) {
      activeRef.current = true
      setIsDragActive(true)
    }
  }, [])

  const onDragLeave = useCallback(
    (e) => {
      if (!activeRef.current && dragDepthRef.current === 0) return
      const { stopPropagation: stopProp } = optsRef.current
      if (stopProp && hasDraggedFiles(e.dataTransfer)) {
        e.stopPropagation()
      }
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      const rel = e.relatedTarget
      const stillInside = Boolean(
        rel && typeof Node !== 'undefined' && rel instanceof Node && e.currentTarget?.contains?.(rel),
      )
      if (dragDepthRef.current === 0 || (rel !== undefined && !stillInside)) {
        clearDrag()
      }
    },
    [clearDrag],
  )

  const onDrop = useCallback(
    (e) => {
      clearDrag()
      const { enabled: isEnabled, preventNavigation: preventNav, stopPropagation: stopProp, unsupportedReason: reason, onDropFiles: cb } =
        optsRef.current
      if (!hasDraggedFiles(e.dataTransfer)) return
      if (hasBlockingModal(e.currentTarget)) return
      if (preventNav || isEnabled || reason) {
        e.preventDefault()
        if (stopProp) e.stopPropagation()
      }
      if (isFileDropHandled(e)) return
      if (!isEnabled && !reason) return
      markFileDropHandled(e)
      const extracted = extractDroppedFiles(e.dataTransfer)
      cb?.(extracted)
    },
    [clearDrag],
  )

  const dropZoneProps = useMemo(
    () => ({ onDragEnter, onDragOver, onDragLeave, onDrop }),
    [onDragEnter, onDragOver, onDragLeave, onDrop],
  )

  return { isDragActive, clearDrag, dropZoneProps }
}

export function UawFileDropOverlay({
  active = false,
  compact = false,
  unsupportedReason = '',
  title = '松手添加为附件',
  subtitle = '支持图片、PDF、代码与文档 · 单文件 ≤ 15\u00A0MB',
}) {
  if (!active) return null
  const isUnsupported = Boolean(unsupportedReason)
  return (
    <div
      className={
        'uaw-file-drop-overlay' +
        (compact ? ' is-compact' : '') +
        (isUnsupported ? ' is-unsupported' : '')
      }
      data-uaw-file-drop-overlay={isUnsupported ? 'unsupported' : 'ready'}
      aria-hidden="true"
    >
      <div className="uaw-file-drop-card">
        <div className="uaw-file-drop-ic">
          <PaperclipIcon size={compact ? 18 : 22} />
        </div>
        <div className="uaw-file-drop-title">
          {isUnsupported ? '当前会话暂不支持本地文件附件' : title}
        </div>
        <div className="uaw-file-drop-sub">
          {isUnsupported ? unsupportedReason : subtitle}
        </div>
      </div>
    </div>
  )
}
