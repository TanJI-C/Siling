/**
 * Lightweight, CSP-safe Lazy Chunk Loader for Siling Workspace.
 *
 * Splits heavy domain libraries (PDF.js, xterm.js, FullCalendar, Milkdown/CodeMirror)
 * out of the core `client.js` bundle so main startup and lightweight macOS popups
 * (`QuickChat`, `Clip`) avoid parsing megabytes of unused code and CSS.
 *
 * Chunks are served content-addressed from `/api/siling.chunk?name=<id>.<hash>.js`
 * and share the live React / UAW singletons exposed by `client.js`.
 */

import React, { forwardRef, useEffect, useState } from 'react'

function getRuntime() {
  if (typeof window === 'undefined') return null
  if (!window.__SilingChunks__) {
    window.__SilingChunks__ = {
      modules: Object.create(null),
      loaded: Object.create(null),
      inflight: Object.create(null),
      hostRequire: null,
      define(chunkId, factory, cssText) {
        if (cssText && typeof document !== 'undefined') {
          const styleId = `siling-chunk-css-${chunkId}`
          if (!document.getElementById(styleId)) {
            const style = document.createElement('style')
            style.id = styleId
            style.dataset.silingChunkCss = chunkId
            style.textContent = cssText
            // Prepend so third-party base CSS never overrides Siling's theme tokens in style.css
            if (document.head.firstChild) {
              document.head.insertBefore(style, document.head.firstChild)
            } else {
              document.head.appendChild(style)
            }
          }
        }
        const mod = { exports: {} }
        const req = (id) => {
          const rt = window.__SilingChunks__
          if (rt.modules && Object.prototype.hasOwnProperty.call(rt.modules, id)) {
            return rt.modules[id]
          }
          if (typeof rt.hostRequire === 'function') {
            return rt.hostRequire(id)
          }
          throw new Error(`Siling lazy chunk "${chunkId}" cannot resolve module "${id}"`)
        }
        factory(req, mod, mod.exports)
        window.__SilingChunks__.loaded[chunkId] = mod.exports
        return mod.exports
      },
    }
  }
  return window.__SilingChunks__
}

export function registerChunkHostRuntime({ hostRequire, modules = {} } = {}) {
  const rt = getRuntime()
  if (!rt) return
  if (typeof hostRequire === 'function') rt.hostRequire = hostRequire
  Object.assign(rt.modules, modules)
}

export function getLoadedChunk(chunkId) {
  const rt = getRuntime()
  return rt?.loaded?.[chunkId] || null
}

export function loadLazyChunk(chunkId) {
  const rt = getRuntime()
  if (!rt) return Promise.reject(new Error('Lazy chunks require a browser environment'))
  if (rt.loaded[chunkId]) return Promise.resolve(rt.loaded[chunkId])
  if (rt.inflight[chunkId]) return rt.inflight[chunkId]

  const manifest = (typeof window !== 'undefined' && window.__SILING_CHUNKS__) || {}
  const fileName = manifest[chunkId]
  if (!fileName) {
    return Promise.reject(new Error(`未找到按需模块清单：${chunkId}`))
  }

  const promise = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = `api/siling.chunk?name=${encodeURIComponent(fileName)}`
    script.async = true
    script.onload = () => {
      script.remove()
      const exp = rt.loaded[chunkId]
      if (exp) resolve(exp)
      else reject(new Error(`按需模块 ${chunkId} 未正确注册导出`))
    }
    script.onerror = () => {
      script.remove()
      delete rt.inflight[chunkId]
      reject(new Error(`加载按需模块失败：${chunkId}`))
    }
    document.head.appendChild(script)
  })

  rt.inflight[chunkId] = promise
  return promise
}

export function createLazyChunkComponent(chunkId, exportName, { label = '模块' } = {}) {
  const LazyWrapper = forwardRef(function LazyChunkHost(props, ref) {
    const cached = getLoadedChunk(chunkId)?.[exportName] || null
    const [Comp, setComp] = useState(() => cached)
    const [err, setErr] = useState('')
    const [attempt, setAttempt] = useState(0)

    useEffect(() => {
      const existing = getLoadedChunk(chunkId)?.[exportName]
      if (existing) {
        setComp(() => existing)
        return undefined
      }
      let alive = true
      setErr('')
      loadLazyChunk(chunkId)
        .then((mod) => {
          if (!alive) return
          const target = mod?.[exportName]
          if (!target) {
            setErr(`模块 ${chunkId} 缺少导出 ${exportName}`)
            return
          }
          setComp(() => target)
        })
        .catch((e) => {
          if (alive) setErr(e?.message || `加载${label}失败`)
        })
      return () => {
        alive = false
      }
    }, [attempt])

    if (Comp) {
      return React.createElement(Comp, ref ? { ...props, ref } : props)
    }
    if (err) {
      return React.createElement(
        'div',
        {
          className: 'siling-chunk-fallback is-error',
          role: 'alert',
          style: {
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            padding: 24,
            minHeight: 160,
            color: 'var(--dsw-alias-label-secondary, #64748b)',
            fontSize: 13,
          },
        },
        React.createElement('span', null, err),
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'uaw-btn',
            onClick: () => setAttempt((n) => n + 1),
          },
          `重新加载${label}`,
        ),
      )
    }
    return React.createElement(
      'div',
      {
        className: 'siling-chunk-fallback is-loading',
        role: 'status',
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          padding: 24,
          minHeight: 160,
          color: 'var(--dsw-alias-label-secondary, #64748b)',
          fontSize: 13,
        },
      },
      React.createElement('span', { className: 'uaw-spin-sm', 'aria-hidden': 'true' }),
      React.createElement('span', null, `正在加载${label}…`),
    )
  })
  LazyWrapper.displayName = `Lazy(${exportName})`
  return LazyWrapper
}
