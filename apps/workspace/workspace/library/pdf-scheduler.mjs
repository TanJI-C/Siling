// Priority render scheduler and bounded LRU canvas eviction for PdfReader.
// Ensures visible/forced pages always render first (preempting off-screen prefetch work),
// cancels pages as soon as they leave the active window, and bounds GPU canvas memory.

export function createPdfRenderScheduler({
  maxConcurrent = 1,
  maxRetained = 10,
  keepRadius = 4,
} = {}) {
  let centerPage = 1
  let disposed = false
  let pumpScheduled = false

  // pageNumber -> { tier, startFn, ac, promise, preempted }
  const active = new Map()
  // pageNumber -> { tier, startFn }
  const queued = new Map()
  // pageNumber -> { evict } (insertion order = LRU, oldest first)
  const retained = new Map()
  // Pages currently in viewport, prefetch window, or forced (never evicted while pinned)
  const pinned = new Set()

  function compareCandidate(aPage, aTier, bPage, bTier) {
    if (aTier !== bTier) return aTier - bTier
    const da = Math.abs(aPage - centerPage)
    const db = Math.abs(bPage - centerPage)
    if (da !== db) return da - db
    return aPage - bPage
  }

  function pickNextQueued() {
    let bestPage = null
    let bestJob = null
    for (const [page, job] of queued.entries()) {
      if (bestPage === null || compareCandidate(page, job.tier, bestPage, bestJob.tier) < 0) {
        bestPage = page
        bestJob = job
      }
    }
    return bestPage === null ? null : { page: bestPage, job: bestJob }
  }

  function pickPreemptableActive(incomingTier) {
    let worstPage = null
    let worstEntry = null
    for (const [page, entry] of active.entries()) {
      if (entry.tier <= incomingTier) continue
      if (worstPage === null || compareCandidate(page, entry.tier, worstPage, worstEntry.tier) > 0) {
        worstPage = page
        worstEntry = entry
      }
    }
    return worstPage === null ? null : { page: worstPage, entry: worstEntry }
  }

  function evictOverflow() {
    if (disposed || retained.size <= maxRetained) return
    const candidates = []
    for (const [page, entry] of retained.entries()) {
      if (pinned.has(page) || active.has(page) || queued.has(page)) continue
      const dist = Math.abs(page - centerPage)
      if (dist <= 1) continue
      candidates.push({ page, entry, far: dist > keepRadius })
    }
    // Evict pages outside keepRadius first (oldest first), then oldest remaining unpinned pages.
    candidates.sort((a, b) => Number(b.far) - Number(a.far))
    for (const item of candidates) {
      if (retained.size <= maxRetained) break
      retained.delete(item.page)
      try {
        item.entry.evict()
      } catch {
        // Ignore cleanup errors from unmounted canvases.
      }
    }
  }

  function flush() {
    pumpScheduled = false
    if (disposed) return
    while (active.size < maxConcurrent && queued.size > 0) {
      const next = pickNextQueued()
      if (!next) break
      const { page, job } = next
      queued.delete(page)
      const ac = new AbortController()
      const entry = { tier: job.tier, startFn: job.startFn, jobKey: job.jobKey, ac, preempted: false }
      active.set(page, entry)
      Promise.resolve()
        .then(() => job.startFn(ac.signal))
        .catch(() => {})
        .finally(() => {
          if (active.get(page) === entry) {
            active.delete(page)
          }
          if (!disposed) {
            evictOverflow()
            pump()
          }
        })
    }
  }

  function pump() {
    if (disposed || pumpScheduled) return
    pumpScheduled = true
    queueMicrotask(flush)
  }

  return {
    setCenter(pageNumber) {
      const next = Math.max(1, Math.floor(Number(pageNumber) || 1))
      if (next === centerPage) return
      centerPage = next
      evictOverflow()
    },

    setPinned(pageNumber, isPinned) {
      if (isPinned) {
        pinned.add(pageNumber)
      } else {
        pinned.delete(pageNumber)
        evictOverflow()
      }
    },

    markRendered(pageNumber, evictFn) {
      if (disposed) return
      retained.delete(pageNumber)
      retained.set(pageNumber, { evict: evictFn })
      evictOverflow()
    },

    unmarkRendered(pageNumber) {
      retained.delete(pageNumber)
    },

    schedule(pageNumber, tier, startFn, jobKey = '') {
      if (disposed) return
      const existing = active.get(pageNumber)
      if (existing) {
        if (jobKey && existing.jobKey === jobKey) {
          existing.tier = Math.min(existing.tier, tier)
          return
        }
        existing.preempted = false
        existing.ac.abort()
        active.delete(pageNumber)
      }
      queued.set(pageNumber, { tier, startFn, jobKey })
      if (active.size >= maxConcurrent) {
        const victim = pickPreemptableActive(tier)
        if (victim) {
          victim.entry.preempted = true
          victim.entry.ac.abort()
          active.delete(victim.page)
          // Re-queue preempted lower-priority job only if it wasn't superseded and is still pinned.
          if (!queued.has(victim.page) && pinned.has(victim.page)) {
            queued.set(victim.page, {
              tier: victim.entry.tier,
              startFn: victim.entry.startFn,
              jobKey: victim.entry.jobKey,
            })
          }
        }
      }
      pump()
    },

    cancel(pageNumber) {
      queued.delete(pageNumber)
      const existing = active.get(pageNumber)
      if (existing) {
        existing.preempted = false
        existing.ac.abort()
        active.delete(pageNumber)
        pump()
      }
    },

    stats() {
      return {
        centerPage,
        activeCount: active.size,
        queuedCount: queued.size,
        retainedCount: retained.size,
        pinnedCount: pinned.size,
      }
    },

    dispose() {
      disposed = true
      queued.clear()
      for (const entry of active.values()) {
        try {
          entry.ac.abort()
        } catch {}
      }
      active.clear()
      retained.clear()
      pinned.clear()
    },
  }
}
