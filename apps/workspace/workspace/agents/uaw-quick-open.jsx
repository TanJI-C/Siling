/**
 * VS Code-Style Quick Open File (`⌘P`) & Go-to-Line (`⌃G` / `:line`) Palette
 * for Unified Agent Workspace.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createImeCompositionTracker } from '../shared/ime-guard.mjs'
import { uawRpc } from './uaw-api.mjs'
import { formatDisplayPath } from './uaw-git-graph.jsx'
import { parseQuickOpenQuery, resolveCodeFileBadge } from './uaw-inspector-helpers.mjs'
import { CloseIcon, FileIcon, SearchIcon } from './uaw-icons.jsx'

function QuickOpenBadge({ fileName = '' }) {
  const badge = resolveCodeFileBadge(fileName)
  if (!badge.tag) return <FileIcon size={13} className="uaw-files-file-ic" />
  return (
    <span className={'uaw-file-ext-ic is-' + badge.tone} aria-hidden="true">
      {badge.tag}
    </span>
  )
}

export function UawQuickOpenModal({
  open = false,
  initialQuery = '',
  cwd = '',
  repoRoot = '',
  targetId = 'local',
  openTabs = [],
  activeFilePreview = null,
  onSelectFile,
  onJumpLine,
  onOpenGlobalSearch,
  onClose,
}) {
  const [query, setQuery] = useState('')
  const [items, setItems] = useState([])
  const [loading, setLoading] = useState(false)
  const [selectedIdx, setSelectedIdx] = useState(0)
  const inputRef = useRef(null)
  const imeRef = useRef(null)
  if (!imeRef.current) imeRef.current = createImeCompositionTracker()
  const ime = imeRef.current

  useEffect(() => {
    if (!open) return
    setQuery(initialQuery || '')
    setSelectedIdx(0)
    const focusInput = () => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      if (initialQuery === ':') {
        el.setSelectionRange(1, 1)
      } else {
        el.select()
      }
    }
    focusInput()
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(focusInput) : 0
    return () => {
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
    }
  }, [open, initialQuery])

  const parsed = useMemo(() => parseQuickOpenQuery(query), [query])

  useEffect(() => {
    if (!open || parsed.isLineOnly || !cwd) {
      setItems([])
      setLoading(false)
      return
    }
    let alive = true
    const timer = setTimeout(() => {
      setLoading(true)
      uawRpc('files.search', { cwd, query: parsed.fileQuery, targetId })
        .then((res) => {
          if (!alive) return
          setItems(Array.isArray(res?.items) ? res.items : [])
        })
        .catch(() => {
          if (alive) setItems([])
        })
        .finally(() => {
          if (alive) setLoading(false)
        })
    }, parsed.fileQuery ? 110 : 0)

    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [open, parsed.isLineOnly, parsed.fileQuery, cwd, targetId])

  const mergedRows = useMemo(() => {
    if (parsed.isLineOnly) return []
    const qLower = parsed.fileQuery.toLowerCase()
    const out = []
    const seen = new Set()

    for (const tab of openTabs || []) {
      const disp = formatDisplayPath(tab.path, repoRoot, cwd)
      const rel = disp.relPath || tab.relativePath || tab.path
      if (qLower && !rel.toLowerCase().includes(qLower) && !tab.name.toLowerCase().includes(qLower)) {
        continue
      }
      seen.add(tab.path)
      out.push({
        key: `tab:${tab.path}`,
        filePath: tab.path,
        fileName: disp.fileName || tab.name,
        dirPath: disp.dirPath,
        relPath: rel,
        isOpenTab: true,
      })
    }

    for (const item of items) {
      const targetFile = item.absolutePath || item.path
      if (seen.has(targetFile)) continue
      seen.add(targetFile)
      const disp = formatDisplayPath(item.path, repoRoot, cwd)
      out.push({
        key: `fs:${targetFile}`,
        filePath: targetFile,
        fileName: disp.fileName || item.name,
        dirPath: disp.dirPath,
        relPath: disp.relPath || item.path,
        isOpenTab: false,
      })
      if (out.length >= 36) break
    }
    return out
  }, [parsed.isLineOnly, parsed.fileQuery, openTabs, items, repoRoot, cwd])

  useEffect(() => {
    setSelectedIdx(0)
  }, [query, mergedRows.length])

  if (!open) return null

  const confirmSelection = () => {
    if (parsed.isLineOnly) {
      if (parsed.line && activeFilePreview) {
        onJumpLine?.(parsed.line)
        onClose?.()
      }
      return
    }
    const row = mergedRows[Math.max(0, Math.min(selectedIdx, mergedRows.length - 1))]
    if (!row) return
    onSelectFile?.({ filePath: row.filePath, cwd, line: parsed.line })
    onClose?.()
  }

  return (
    <div
      className="uaw-qo-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose?.()
      }}
    >
      <div
        className="uaw-qo-modal"
        role="dialog"
        aria-modal="true"
        aria-label="快速打开文件或跳转到指定行"
        data-uaw-quick-open=""
      >
        <div className="uaw-qo-input-row">
          <SearchIcon size={14} className="uaw-qo-ic" />
          <input
            ref={inputRef}
            type="text"
            className="uaw-qo-input"
            data-uaw-quick-open-input=""
            value={query}
            placeholder={
              activeFilePreview
                ? '输入文件名快速打开，或输入 :行号 跳转到当前文件指定行…'
                : '输入文件名快速打开工作区文件（支持 路径:行号）…'
            }
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={ime.onCompositionStart}
            onCompositionUpdate={ime.onCompositionUpdate}
            onCompositionEnd={ime.onCompositionEnd}
            onBlur={ime.reset}
            onKeyDown={(e) => {
              if (ime.shouldIgnoreKeyDown(e)) return
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                onClose?.()
                return
              }
              if (e.key === 'Enter') {
                e.preventDefault()
                confirmSelection()
                return
              }
              if (!parsed.isLineOnly && mergedRows.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setSelectedIdx((i) => (i + 1) % mergedRows.length)
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setSelectedIdx((i) => (i <= 0 ? mergedRows.length - 1 : i - 1))
                }
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="uaw-ghost-icon is-sm"
              aria-label="清空"
              onClick={() => {
                setQuery('')
                inputRef.current?.focus()
              }}
            >
              <CloseIcon size={12} />
            </button>
          )}
        </div>

        <div className="uaw-qo-body">
          {parsed.isLineOnly ? (
            <div className="uaw-qo-line-hint">
              {!activeFilePreview ? (
                <span>当前没有已打开的代码文件，请先输入文件名打开文件。</span>
              ) : parsed.line ? (
                <button type="button" className="uaw-qo-row is-selected" onClick={confirmSelection}>
                  <span className="uaw-qo-line-pill uaw-tabular">L{parsed.line}</span>
                  <span className="uaw-qo-fname">
                    跳转到 {activeFilePreview.name} 第 {parsed.line} 行
                  </span>
                  {activeFilePreview.lineCount > 0 && (
                    <span className="uaw-qo-fdir uaw-tabular">共 {activeFilePreview.lineCount} 行</span>
                  )}
                </button>
              ) : (
                <span>
                  在 <strong>{activeFilePreview.name}</strong> 中输入目标行号（1 – {activeFilePreview.lineCount || '?'}）后按 Enter 跳转。
                </span>
              )}
            </div>
          ) : !cwd ? (
            <div className="uaw-qo-empty">当前会话未绑定工作目录。</div>
          ) : loading && mergedRows.length === 0 ? (
            <div className="uaw-qo-empty">
              <span className="uaw-spin-xs" /> 正在搜索工作区文件…
            </div>
          ) : mergedRows.length === 0 ? (
            <div className="uaw-qo-empty">
              <span>未找到匹配「{parsed.fileQuery}」的文件</span>
              {onOpenGlobalSearch && parsed.fileQuery.length >= 2 && (
                <button
                  type="button"
                  className="uaw-tiny-btn is-accent"
                  onClick={() => {
                    const q = parsed.fileQuery
                    onClose?.()
                    onOpenGlobalSearch(q)
                  }}
                >
                  改为全局搜索文件内容「{parsed.fileQuery}」
                </button>
              )}
            </div>
          ) : (
            <div className="uaw-qo-list" role="listbox" aria-label="快速打开文件结果">
              {mergedRows.map((row, idx) => {
                const isSel = idx === selectedIdx
                return (
                  <button
                    key={row.key}
                    type="button"
                    role="option"
                    aria-selected={isSel}
                    className={'uaw-qo-row' + (isSel ? ' is-selected' : '')}
                    onMouseEnter={() => setSelectedIdx(idx)}
                    onClick={() => {
                      onSelectFile?.({ filePath: row.filePath, cwd, line: parsed.line })
                      onClose?.()
                    }}
                  >
                    <QuickOpenBadge fileName={row.fileName} />
                    <span className="uaw-qo-fname">{row.fileName}</span>
                    {parsed.line && <span className="uaw-qo-line-pill uaw-tabular">:{parsed.line}</span>}
                    {row.dirPath && <span className="uaw-qo-fdir">{row.dirPath}</span>}
                    {row.isOpenTab && <span className="uaw-qo-open-tag">已打开</span>}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <div className="uaw-qo-foot">
          <span><kbd>↑↓</kbd> 选择</span>
          <span><kbd>Enter</kbd> 打开</span>
          <span><kbd>:行号</kbd> 跳行</span>
          <span><kbd>⇧⌘F</kbd> 全局搜索</span>
          <span><kbd>Esc</kbd> 关闭</span>
        </div>
      </div>
    </div>
  )
}
