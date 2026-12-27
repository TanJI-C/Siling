/**
 * Shared right-click context menu hook + feedback toast for local file links
 * (`[data-uaw-file]`) across Agent 工作台, Floating Chat, Quick Chat, Side Question,
 * and Inspector Markdown preview.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { uawRpc } from './uaw-api.mjs'
import { UawContextMenu } from './uaw-context-menu.jsx'
import { buildFileLinkMeta, extractFileTriggerPayload, formatFileMentionRef } from './uaw-file-link-helpers.mjs'
import {
  AlertCircleIcon,
  AtSignIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  EyeIcon,
  FileDiffIcon,
  FolderOpenIcon,
  TerminalIcon,
} from './uaw-icons.jsx'

export async function copyTextToClipboard(text) {
  const value = String(text ?? '')
  if (!value) return false
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value)
      return true
    } catch {
      // Fall back to execCommand below (e.g. non-HTTPS / WKWebView permissions)
    }
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = value
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    ta.style.pointerEvents = 'none'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return Boolean(ok)
  } catch {
    return false
  }
}

function FileLinkFeedbackToast({ toast, onDismiss }) {
  if (!toast || !toast.message || typeof document === 'undefined') return null
  const isError = toast.tone === 'error'
  return createPortal(
    <div
      className={'uaw-file-link-toast' + (isError ? ' is-error' : ' is-success')}
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      data-uaw-file-link-toast={toast.tone}
    >
      <span className="uaw-file-link-toast-ic" aria-hidden="true">
        {isError ? <AlertCircleIcon size={14} /> : <CheckIcon size={14} />}
      </span>
      <span className="uaw-file-link-toast-text" title={toast.detail || toast.message}>
        {toast.message}
      </span>
      {isError && (
        <button
          type="button"
          className="uaw-file-link-toast-close"
          aria-label="关闭提示"
          onClick={onDismiss}
        >
          <CloseIcon size={12} />
        </button>
      )}
    </div>,
    document.body,
  )
}

function triggerCopyWithToast(text, successMsg, failMsg, showToast) {
  void copyTextToClipboard(text).then((ok) => {
    if (ok) showToast('success', successMsg, text)
    else showToast('error', failMsg, text)
  })
}

function triggerRevealWithToast(meta, showToast, verb = '打开') {
  void uawRpc('files.reveal', {
    filePath: meta.revealPath,
    cwd: meta.revealCwd,
    targetId: meta.targetId,
  })
    .then(() => {
      showToast('success', '已在 Finder 中定位', meta.revealPath)
    })
    .catch((err) => {
      const rawErr = String(err?.message || '').trim()
      const msg = rawErr.startsWith('文件或目录不存在')
        ? `找不到「${meta.baseName}」，请确认路径存在`
        : rawErr || `无法在 Finder 中${verb}「${meta.baseName}」`
      showToast('error', msg, rawErr || meta.revealPath)
    })
}

/**
 * Shared context-menu item builder for Explorer files/directories, search results,
 * open editor tabs, and Git changed-file trees so labels, icons, shortcuts, copy
 * feedback, and Finder reveal behavior stay unified across all Inspector surfaces.
 */
export function buildFileEntryMenuItems({
  meta,
  kind = 'file', // 'file' | 'dir'
  showToast,
  onOpenPreview = null,
  openPreviewLabel = '打开预览',
  onViewDiff = null,
  isExpanded = undefined,
  onToggleExpand = null,
  onInsertToComposer = null,
  onOpenTerminal = null,
  tabActions = null, // { onClose, onCloseOthers, canCloseOthers, onCloseRight, canCloseRight, onCloseAll }
} = {}) {
  if (!meta) return []
  const isDir = kind === 'dir'
  const list = [{ id: 'entry-label', type: 'label', label: meta.headerLabel }]

  if (tabActions) {
    if (tabActions.onClose) {
      list.push({
        id: 'tab-close',
        label: '关闭标签',
        icon: <CloseIcon size={14} />,
        onSelect: tabActions.onClose,
      })
    }
    if (tabActions.onCloseOthers) {
      list.push({
        id: 'tab-close-others',
        label: '关闭其他标签',
        disabled: !tabActions.canCloseOthers,
        onSelect: tabActions.onCloseOthers,
      })
    }
    if (tabActions.onCloseRight) {
      list.push({
        id: 'tab-close-right',
        label: '关闭右侧标签',
        disabled: !tabActions.canCloseRight,
        onSelect: tabActions.onCloseRight,
      })
    }
    if (tabActions.onCloseAll) {
      list.push({
        id: 'tab-close-all',
        label: '关闭全部标签',
        onSelect: tabActions.onCloseAll,
      })
    }
    list.push({ id: 'div-tab', type: 'divider' })
  }

  let hasActionGroup = false
  if (onViewDiff) {
    list.push({
      id: 'view-diff',
      label: '查看差异',
      icon: <FileDiffIcon size={14} />,
      onSelect: onViewDiff,
    })
    hasActionGroup = true
  }
  if (onOpenPreview) {
    list.push({
      id: 'preview',
      label: openPreviewLabel,
      icon: <EyeIcon size={14} />,
      onSelect: onOpenPreview,
    })
    hasActionGroup = true
  }
  if (onToggleExpand && typeof isExpanded === 'boolean') {
    list.push({
      id: 'toggle-expand',
      label: isExpanded ? (isDir ? '收起文件夹' : '折叠结果') : isDir ? '展开文件夹' : '展开结果',
      icon: isExpanded ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />,
      onSelect: onToggleExpand,
    })
    hasActionGroup = true
  }
  if (onInsertToComposer && !isDir) {
    const mention = formatFileMentionRef(meta)
    if (mention) {
      list.push({
        id: 'insert-mention',
        label: '引用到对话',
        icon: <AtSignIcon size={14} />,
        onSelect: () => onInsertToComposer(mention),
      })
      hasActionGroup = true
    }
  }
  if (isDir && onOpenTerminal) {
    list.push({
      id: 'open-terminal',
      label: '在终端中打开',
      icon: <TerminalIcon size={14} />,
      onSelect: onOpenTerminal,
    })
    hasActionGroup = true
  }

  if (hasActionGroup) {
    list.push({ id: 'div-primary', type: 'divider' })
  }

  list.push({
    id: 'copy-path',
    label: '复制路径',
    icon: <CopyIcon size={14} />,
    onSelect: () => {
      triggerCopyWithToast(
        meta.copyPath,
        isDir ? '已复制目录路径' : '已复制文件路径',
        '复制路径失败，请检查剪贴板权限',
        showToast,
      )
    },
  })

  if (meta.relativeCopyPath) {
    list.push({
      id: 'copy-rel-path',
      label: '复制相对路径',
      icon: <CopyIcon size={14} />,
      onSelect: () => {
        triggerCopyWithToast(
          meta.relativeCopyPath,
          '已复制相对路径',
          '复制相对路径失败，请检查剪贴板权限',
          showToast,
        )
      },
    })
  }

  if (meta.copyPathWithLine) {
    list.push({
      id: 'copy-path-line',
      label: '复制路径（含行号）',
      shortcut: meta.lineSuffix,
      icon: <CopyIcon size={14} />,
      onSelect: () => {
        triggerCopyWithToast(
          meta.copyPathWithLine,
          '已复制路径（含行号）',
          '复制路径失败，请检查剪贴板权限',
          showToast,
        )
      },
    })
  }

  if (meta.baseName) {
    list.push({
      id: 'copy-name',
      label: isDir ? '复制文件夹名' : '复制文件名',
      icon: <CopyIcon size={14} />,
      onSelect: () => {
        triggerCopyWithToast(
          meta.baseName,
          isDir ? '已复制文件夹名' : '已复制文件名',
          '复制名称失败，请检查剪贴板权限',
          showToast,
        )
      },
    })
  }

  list.push({ id: 'div-finder', type: 'divider' })
  list.push({
    id: 'reveal-finder',
    label: '在 Finder 中显示',
    icon: <FolderOpenIcon size={14} />,
    disabled: !meta.isLocal,
    shortcut: !meta.isLocal ? '仅本地' : undefined,
    onSelect: () => {
      triggerRevealWithToast(meta, showToast, '显示')
    },
  })

  return list
}

export function useUawFileLinkContextMenu({
  cwd = '',
  baseDir = '',
  targetId = 'local',
  onOpenFile = null,
  openLabel = '在右侧预览',
} = {}) {
  const [menu, setMenu] = useState(null) // { x, y, entryKey?, ariaLabel?, meta?, items? }
  const [toast, setToast] = useState(null) // { tone: 'success' | 'error', message, detail? }
  const openerRef = useRef(null)
  const toastTimerRef = useRef(null)

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current)
      toastTimerRef.current = null
    }
  }, [])

  const dismissToast = useCallback(() => {
    clearToastTimer()
    setToast(null)
  }, [clearToastTimer])

  const showToast = useCallback(
    (tone, message, detail = '') => {
      clearToastTimer()
      setToast({ tone, message, detail })
      toastTimerRef.current = setTimeout(() => {
        toastTimerRef.current = null
        setToast(null)
      }, tone === 'error' ? 4500 : 1800)
    },
    [clearToastTimer],
  )

  useEffect(() => () => clearToastTimer(), [clearToastTimer])

  const closeMenu = useCallback((reason = '') => {
    const opener = openerRef.current
    openerRef.current = null
    setMenu(null)
    if (reason === 'escape' && opener && opener.isConnected && typeof opener.focus === 'function') {
      opener.focus({ preventScroll: true })
    }
  }, [])

  const openMenu = useCallback(({ event = null, x = 0, y = 0, opener = null, entryKey = '', ariaLabel = '', items = [] }) => {
    if (event) {
      event.preventDefault()
      event.stopPropagation()
    }
    const resolvedOpener =
      opener ||
      (event?.currentTarget instanceof HTMLElement
        ? event.currentTarget.matches('button, a, [tabindex], [role="tab"]')
          ? event.currentTarget
          : event.currentTarget.querySelector('button, a, [tabindex]') || event.currentTarget
        : null)
    openerRef.current = resolvedOpener
    setMenu({
      x: event ? event.clientX : x,
      y: event ? event.clientY : y,
      entryKey,
      ariaLabel,
      items,
    })
  }, [])

  const handleContextMenu = useCallback(
    (event) => {
      const trigger = event.target?.closest?.('[data-uaw-file]')
      if (!trigger) return
      const payload = extractFileTriggerPayload(trigger)
      if (!payload) return
      event.preventDefault()
      event.stopPropagation()
      openerRef.current = trigger instanceof HTMLElement ? trigger : null
      const meta = buildFileLinkMeta({
        filePath: payload.filePath,
        line: payload.line,
        endLine: payload.endLine,
        cwd,
        baseDir,
        targetId,
      })
      setMenu({ x: event.clientX, y: event.clientY, meta })
    },
    [cwd, baseDir, targetId],
  )

  const items = useMemo(() => {
    if (Array.isArray(menu?.items)) return menu.items
    if (!menu?.meta) return []
    const { meta } = menu
    const list = [{ id: 'file-label', type: 'label', label: meta.headerLabel }]

    if (onOpenFile) {
      list.push({
        id: 'preview',
        label: openLabel,
        icon: <EyeIcon size={14} />,
        onSelect: () => {
          onOpenFile({
            filePath: meta.baseDir ? meta.resolvedPath || meta.rawPath : meta.rawPath,
            line: meta.line,
            endLine: meta.endLine,
          })
        },
      })
      list.push({ id: 'div-preview', type: 'divider' })
    }

    list.push({
      id: 'copy-path',
      label: '复制路径',
      icon: <CopyIcon size={14} />,
      onSelect: () => {
        triggerCopyWithToast(meta.copyPath, '已复制文件路径', '复制路径失败，请检查剪贴板权限', showToast)
      },
    })

    if (meta.relativeCopyPath) {
      list.push({
        id: 'copy-rel-path',
        label: '复制相对路径',
        icon: <CopyIcon size={14} />,
        onSelect: () => {
          triggerCopyWithToast(meta.relativeCopyPath, '已复制相对路径', '复制相对路径失败，请检查剪贴板权限', showToast)
        },
      })
    }

    if (meta.copyPathWithLine) {
      list.push({
        id: 'copy-path-line',
        label: '复制路径（含行号）',
        shortcut: meta.lineSuffix,
        icon: <CopyIcon size={14} />,
        onSelect: () => {
          triggerCopyWithToast(
            meta.copyPathWithLine,
            '已复制路径（含行号）',
            '复制路径失败，请检查剪贴板权限',
            showToast,
          )
        },
      })
    }

    list.push({ id: 'div-finder', type: 'divider' })
    list.push({
      id: 'reveal-finder',
      label: '在 Finder 中打开',
      icon: <FolderOpenIcon size={14} />,
      disabled: !meta.isLocal,
      shortcut: !meta.isLocal ? '仅本地' : undefined,
      onSelect: () => {
        triggerRevealWithToast(meta, showToast, '打开')
      },
    })

    return list
  }, [menu, onOpenFile, openLabel, showToast])

  const overlay = (
    <>
      <UawContextMenu
        open={Boolean(menu)}
        x={menu?.x || 0}
        y={menu?.y || 0}
        items={items}
        ariaLabel={
          menu?.ariaLabel || (menu?.meta ? `${menu.meta.baseName} 文件操作` : '文件链接操作')
        }
        onClose={closeMenu}
      />
      <FileLinkFeedbackToast toast={toast} onDismiss={dismissToast} />
    </>
  )

  return {
    handleContextMenu,
    openMenu,
    showToast,
    openEntryKey: menu?.entryKey || '',
    closeMenu,
    overlay,
  }
}
