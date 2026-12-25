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
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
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

// 3. Post-boot GC + adaptive idle heap compaction (requires --expose-gc)
if (typeof globalThis.gc === 'function') {
  let floorHeap = 0
  let lastIdleGcAt = 0
  let lastDiagAt = 0
  const MIN_IDLE_GC_INTERVAL_MS = 30_000
  const MIN_RECLAIM_BYTES = 4 * 1024 * 1024
  const MIN_HEADROOM_BYTES = 32 * 1024 * 1024
  const MAX_DIAG_BYTES = 2 * 1024 * 1024
  const heapLimitFlag = process.execArgv.find((a) => a.startsWith('--max-old-space-size='))
  const heapLimitMB = Math.max(128, Number(heapLimitFlag?.split('=')[1]) || 512)

  const recordGcDiag = (level, message, details) => {
    const dshHome = process.env.DSH_HOME
    if (!dshHome) return
    const now = Date.now()
    if (now - lastDiagAt < MIN_IDLE_GC_INTERVAL_MS) return
    lastDiagAt = now
    try {
      const dir = join(dshHome, 'uaw', 'logs')
      mkdirSync(dir, { recursive: true })
      const fp = join(dir, 'diagnostics.jsonl')
      try {
        if (statSync(fp).size >= MAX_DIAG_BYTES) renameSync(fp, `${fp}.prev`)
      } catch {}
      const line = JSON.stringify({ ts: new Date(now).toISOString(), pid: process.pid, level, source: 'runtime.gc', msg: message, details })
      appendFileSync(fp, `${line}\n`, { encoding: 'utf8', mode: 0o600 })
    } catch {}
  }

  const sweep = () => {
    try {
      globalThis.gc()
      const used = process.memoryUsage().heapUsed
      floorHeap = used
    } catch {}
  }
  const postBoot1 = setTimeout(sweep, 1_500)
  postBoot1.unref?.()
  const postBoot2 = setTimeout(sweep, 4_500)
  postBoot2.unref?.()

  const idleCheck = setInterval(() => {
    try {
      const now = Date.now()
      if (now - lastIdleGcAt < MIN_IDLE_GC_INTERVAL_MS) return
      const mem = process.memoryUsage()
      const before = mem.heapUsed
      const highPressure = before >= heapLimitMB * 1024 * 1024 * 0.75
      const threshold = Math.max(floorHeap * 1.5, floorHeap + MIN_HEADROOM_BYTES)
      if (floorHeap > 0 && (before > threshold || highPressure)) {
        lastIdleGcAt = now
        globalThis.gc()
        const afterMem = process.memoryUsage()
        const after = afterMem.heapUsed
        // Adapt the baseline to live resident data so we never thrash full GC every interval.
        floorHeap = before - after < MIN_RECLAIM_BYTES ? after : Math.min(after, floorHeap)
        const mb = (n) => Math.round((n / (1024 * 1024)) * 10) / 10
        recordGcDiag(highPressure ? 'warn' : 'info', `gc heap=${mb(before)}MB->${mb(after)}MB rss=${mb(afterMem.rss)}MB limit=${heapLimitMB}MB`, {
          beforeMB: mb(before),
          afterMB: mb(after),
          reclaimedMB: mb(before - after),
          rssMB: mb(afterMem.rss),
          floorMB: mb(floorHeap),
          limitMB: heapLimitMB,
          highPressure,
        })
      }
    } catch {}
  }, 15_000)
  idleCheck.unref?.()
}
