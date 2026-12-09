/**
 * Zero-manifest Node 24 runtime preload hook for DeepSeek Harness.
 *
 * Loaded via `node --expose-gc --import runtime-loader.mjs apps/cli/lib/bin.js ...`:
 * 1. Computes `sha1(absPath)` directly against `~/.cache/dsh-runtime-min-cache/v3`
 *    with 0 bytes of in-memory manifest tables, verifying the 1-line `(mtimeMs, size)`
 *    header so edited files transparently bypass stale cache entries.
 * 2. Serves pure-ASCII minified ESM, CJS, and large JSON modules with lossless
 *    lazy-loading transforms pre-applied.
 * 3. Runs a post-boot GC sweep and gentle idle compaction so V8 releases temporary
 *    startup and request pages back to macOS (`MADV_FREE`).
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import Module from 'node:module'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const CACHE_VERSION = 'v9'
const cacheDir =
  process.env.DSH_RUNTIME_CACHE_DIR || join(homedir(), '.cache', 'dsh-runtime-min-cache', CACHE_VERSION)
const cacheAvailable = existsSync(cacheDir)

function readCached(absPath, isJson) {
  if (!cacheAvailable) return null
  const ext = isJson ? '.json' : '.js'
  const outPath = join(cacheDir, createHash('sha1').update(absPath).digest('hex') + ext)
  if (!existsSync(outPath)) return null
  try {
    const st = statSync(absPath)
    const buf = readFileSync(outPath)
    const nl = buf.indexOf(10) // '\n'
    if (nl === -1) return null
    const expected = isJson ? `${st.mtimeMs}:${st.size}` : `/*@dsh:${st.mtimeMs}:${st.size}*/`
    if (buf.subarray(0, nl).toString('utf8') !== expected) return null
    return buf.subarray(nl + 1).toString('utf8')
  } catch {
    return null
  }
}

// 1. ESM hook (Node 24 synchronous registerHooks)
if (cacheAvailable && typeof Module.registerHooks === 'function') {
  Module.registerHooks({
    load(url, context, nextLoad) {
      if (!url.startsWith('file://')) return nextLoad(url, context)
      const absPath = fileURLToPath(url)
      const ext = extname(absPath)
      if (ext !== '.js' && ext !== '.mjs' && ext !== '.cjs') return nextLoad(url, context)

      if (context.format === 'module') {
        const cached = readCached(absPath, false)
        if (cached !== null) {
          return { format: 'module', shortCircuit: true, source: cached }
        }
        return nextLoad(url, context)
      }

      const res = nextLoad(url, context)
      if (res && (res.format === 'module' || res.format === 'commonjs')) {
        const cached = readCached(absPath, false)
        if (cached !== null) {
          return { ...res, source: cached }
        }
      }
      return res
    },
  })
}

// 2. CJS `.js` & `.json` hooks
if (cacheAvailable) {
  const origJs = Module._extensions['.js']
  Module._extensions['.js'] = function dshMinJs(mod, filename) {
    const cached = readCached(filename, false)
    if (cached !== null) {
      mod._compile(cached, filename)
      return
    }
    return origJs.call(this, mod, filename)
  }

  const origJson = Module._extensions['.json']
  Module._extensions['.json'] = function dshMinJson(mod, filename) {
    const cached = readCached(filename, true)
    if (cached !== null) {
      mod.exports = JSON.parse(cached)
      return
    }
    return origJson.call(this, mod, filename)
  }
}

// 3. Post-boot GC + gentle idle heap compaction (requires --expose-gc)
if (typeof globalThis.gc === 'function') {
  let baselineHeap = 0
  const sweep = () => {
    try {
      globalThis.gc()
      globalThis.gc()
      const used = process.memoryUsage().heapUsed
      if (baselineHeap === 0 || used < baselineHeap) baselineHeap = used
    } catch {}
  }
  const postBoot1 = setTimeout(sweep, 1_500)
  postBoot1.unref?.()
  const postBoot2 = setTimeout(sweep, 4_500)
  postBoot2.unref?.()

  const idleCheck = setInterval(() => {
    try {
      const { heapUsed } = process.memoryUsage()
      if (baselineHeap > 0 && heapUsed > baselineHeap + 4 * 1024 * 1024) {
        globalThis.gc()
        globalThis.gc()
      }
    } catch {}
  }, 15_000)
  idleCheck.unref?.()
}
