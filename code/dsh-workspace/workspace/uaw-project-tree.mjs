/**
 * Project / Workspace Grouping, Tree Nesting, Pin Surfacing & Watermark Logic for UAW Sidebar.
 *
 * Modeled directly on DeepSeek Harness `packages/client/ui-workspace/src/client/tree.ts`
 * and `WorkspaceBrowser.tsx`:
 * - Canonicalizes project roots (folds `.worktrees/<name>` into its parent repo)
 * - Places empty / home-directory conversations into a clean `未指定项目` bucket at bottom
 * - Supports explicit `customWorkspaces` (shown even with 0 sessions) and `hiddenWorkspaces`
 *   (filtered out of the main active workspace tree)
 * - Strictly pins `pinned === true` sessions at the top of every project & flat view (even with
 *   manual drag ordering) and ensures pinned sessions are never hidden behind the 5-item watermark
 * - Surfaces projects containing pinned sessions clearly
 * - Disambiguates duplicate folder basenames with their shortest differing parent suffix
 * - Classifies noisy/temporary/single-session workspaces for batch cleanup
 */

export const UNGROUPED_KEY = '__ungrouped__'
export const CHATGPT_WEB_KEY = '__chatgpt_web__'
export const QUICK_CHAT_KEY = '__quick_chat__'
export const SESSION_WATERMARK_BASE = 5
export const SESSION_WATERMARK_STEP = 10
export const SESSION_WATERMARK_AUTO_MAX = 50

export function normalizePosixPath(rawPath = '') {
  const s = String(rawPath || '').trim()
  if (!s) return ''
  const unified = s.replace(/\\/g, '/')
  if (unified === '/') return '/'
  return unified.replace(/\/+$/, '')
}

/**
 * Resolve the canonical project root for a session's working directory:
 * - Empty path or exact home directory -> '' (ungrouped general sessions)
 * - `<repo>/.worktrees/<wt>` or `<repo>/.git/worktrees/<wt>` -> `<repo>`
 */
export function canonicalProjectPath(cwd = '', homeDir = '') {
  const norm = normalizePosixPath(cwd)
  if (!norm) return ''
  const normHome = normalizePosixPath(homeDir)
  if (normHome && norm === normHome) return ''

  const wtMatch = /^(.+?)\/\.worktrees\/[^/]+(?:\/.*)?$/.exec(norm)
  if (wtMatch && wtMatch[1]) return wtMatch[1]

  const gitWtMatch = /^(.+?)\/\.git\/worktrees\/[^/]+(?:\/.*)?$/.exec(norm)
  if (gitWtMatch && gitWtMatch[1]) return gitWtMatch[1]

  return norm
}

function normalizeWorkspacePath(rawPath = '', homeDir = '') {
  const canonical = canonicalProjectPath(rawPath, homeDir)
  if (canonical) return canonical
  return normalizePosixPath(rawPath)
}

export function abbreviateHomePath(rawPath = '', homeDir = '') {
  const norm = normalizePosixPath(rawPath)
  const normHome = normalizePosixPath(homeDir)
  if (!norm) return ''
  if (normHome && norm === normHome) return '~'
  if (normHome && norm.startsWith(`${normHome}/`)) return `~${norm.slice(normHome.length)}`
  return norm
}

export function pathBasename(p = '') {
  const norm = normalizePosixPath(p)
  if (!norm || norm === '/') return norm || ''
  const parts = norm.split('/').filter(Boolean)
  return parts[parts.length - 1] || norm
}

function pathParentHint(p = '', homeDir = '') {
  const abbr = abbreviateHomePath(p, homeDir)
  const parts = abbr.split('/').filter(Boolean)
  if (parts.length <= 1) return ''
  return parts[parts.length - 2] || ''
}

function sessionTimestamp(s) {
  return Date.parse(s?.updatedAt || s?.createdAt || 0) || 0
}

function isAttentionSession(s) {
  return s?.status === 'running' || s?.status === 'waiting_approval' || s?.status === 'waiting_input'
}

function isPinnedSession(s) {
  return Boolean(s?.pinned)
}

function applyManualOrder(items, keyFn, savedOrder = []) {
  if (!Array.isArray(savedOrder) || !savedOrder.length) return items
  const rank = new Map(savedOrder.map((k, idx) => [k, idx]))
  return [...items].sort((a, b) => {
    const ka = keyFn(a)
    const kb = keyFn(b)
    const ra = rank.has(ka) ? rank.get(ka) : Infinity
    const rb = rank.has(kb) ? rank.get(kb) : Infinity
    if (ra !== rb) return ra - rb
    return 0
  })
}

export function sortSessionsInGroup(sessions = [], savedOrder = []) {
  const recency = [...sessions].sort((a, b) => {
    const aPin = isPinnedSession(a)
    const bPin = isPinnedSession(b)
    if (aPin !== bPin) return aPin ? -1 : 1
    const aAtt = isAttentionSession(a)
    const bAtt = isAttentionSession(b)
    if (aAtt !== bAtt) return aAtt ? -1 : 1
    const diff = sessionTimestamp(b) - sessionTimestamp(a)
    if (diff !== 0) return diff
    return String(a.sessionKey || '').localeCompare(String(b.sessionKey || ''))
  })
  if (!savedOrder?.length) return recency
  // Pinned sessions ALWAYS remain strictly above unpinned sessions, even with manual drag order.
  const pinned = recency.filter((s) => isPinnedSession(s))
  const rest = recency.filter((s) => !isPinnedSession(s))
  return [
    ...applyManualOrder(pinned, (s) => s.sessionKey, savedOrder),
    ...applyManualOrder(rest, (s) => s.sessionKey, savedOrder),
  ]
}

const TEMP_NAME_PATTERNS = [
  /^ssh-(ed25519|rsa|ecdsa|dss)[-_]/i,
  /^https?[-_]/i,
  /^new-chat$/i,
  /^(tmp|temp|scratch|untitled|playground|sandbox|test-\d+|uaw-e2e-)/i,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i,
  /^AAAAC3Nza/i,
]

const TEMP_PATH_PATTERNS = [
  /^\/(tmp|private\/tmp|var\/folders|private\/var\/folders)(\/|$)/i,
  /\/(\.Trash|Caches|Library\/Caches)(\/|$)/i,
  /\/Codex\/\d{4}-\d{2}-\d{2}(\/|$)/i,
  /\/\.gemini\/antigravity\/brain(\/|$)/i,
]

/**
 * Classify a workspace path for smart cleanup badges.
 */
export function classifyWorkspace({ cwd = '', label = '', sessionCount = 0, isCustom = false } = {}) {
  const norm = normalizePosixPath(cwd)
  const base = label || pathBasename(norm)
  const looksEncodedOrRandom = base.length >= 34 && !/\s/.test(base) && /[A-Za-z0-9+/_=-]{24,}/.test(base)
  const isTempOrScattered =
    Boolean(norm) &&
    (TEMP_NAME_PATTERNS.some((re) => re.test(base)) ||
      TEMP_PATH_PATTERNS.some((re) => re.test(norm)) ||
      looksEncodedOrRandom)
  const isEmpty = sessionCount === 0
  const isSingleSession = sessionCount === 1

  const badges = []
  if (isTempOrScattered) badges.push({ id: 'temp', label: '临时/散落路径', tone: 'warn' })
  if (isSingleSession) badges.push({ id: 'single', label: '仅 1 条会话', tone: 'muted' })
  else if (isEmpty) badges.push({ id: 'empty', label: '空工作区', tone: 'muted' })
  if (isCustom) badges.push({ id: 'custom', label: '手动添加', tone: 'info' })

  return {
    isTempOrScattered,
    isSingleSession,
    isEmpty,
    badges,
  }
}

/**
 * Summarize all discovered local workspaces (both active and hidden) for the Workspace Cleanup Manager.
 */
export function collectDiscoveredWorkspaces(
  sessions = [],
  { homeDir = '', customWorkspaces = [], hiddenWorkspaces = [] } = {},
) {
  const customSet = new Set(
    (customWorkspaces || []).map((p) => normalizeWorkspacePath(p, homeDir)).filter(Boolean),
  )
  const hiddenSet = new Set(
    (hiddenWorkspaces || []).map((p) => normalizeWorkspacePath(p, homeDir)).filter(Boolean),
  )

  const byPath = new Map()
  const ensureEntry = (path) => {
    if (!path) return null
    if (!byPath.has(path)) {
      byPath.set(path, {
        path,
        label: pathBasename(path),
        displayPath: abbreviateHomePath(path, homeDir),
        disambiguator: '',
        sessionCount: 0,
        archivedSessionCount: 0,
        totalSessionCount: 0,
        pinnedCount: 0,
        latestAt: 0,
        isCustom: customSet.has(path),
        isHidden: hiddenSet.has(path),
      })
    }
    return byPath.get(path)
  }

  for (const s of sessions || []) {
    if ((s.targetId || 'local') !== 'local') continue
    const projPath = canonicalProjectPath(s.cwd, homeDir)
    if (!projPath) continue
    const entry = ensureEntry(projPath)
    if (!entry) continue
    entry.totalSessionCount += 1
    if (s.archived) entry.archivedSessionCount += 1
    else entry.sessionCount += 1
    if (isPinnedSession(s) && !s.archived) entry.pinnedCount += 1
    const ts = sessionTimestamp(s)
    if (ts > entry.latestAt) entry.latestAt = ts
  }

  for (const p of customSet) ensureEntry(p)
  for (const p of hiddenSet) ensureEntry(p)

  const all = [...byPath.values()]
  const byLabel = new Map()
  for (const item of all) {
    if (!byLabel.has(item.label)) byLabel.set(item.label, [])
    byLabel.get(item.label).push(item)
  }
  for (const dupes of byLabel.values()) {
    if (dupes.length <= 1) continue
    for (const item of dupes) item.disambiguator = pathParentHint(item.path, homeDir)
  }

  const enriched = all.map((item) => ({
    ...item,
    classification: classifyWorkspace({
      cwd: item.path,
      label: item.label,
      sessionCount: item.sessionCount,
      isCustom: item.isCustom,
    }),
  }))

  const active = enriched
    .filter((w) => !w.isHidden && (w.sessionCount > 0 || w.isCustom))
    .sort((a, b) => {
      if (a.classification.isTempOrScattered !== b.classification.isTempOrScattered) {
        return a.classification.isTempOrScattered ? -1 : 1
      }
      if (a.sessionCount !== b.sessionCount && (a.sessionCount <= 1 || b.sessionCount <= 1)) {
        return a.sessionCount - b.sessionCount
      }
      const diff = b.latestAt - a.latestAt
      if (diff !== 0) return diff
      return a.label.localeCompare(b.label)
    })

  const hidden = enriched
    .filter((w) => w.isHidden)
    .sort((a, b) => {
      const diff = b.latestAt - a.latestAt
      if (diff !== 0) return diff
      return a.label.localeCompare(b.label)
    })

  return { active, hidden }
}

/**
 * Derive collapsible project groups (and optional parent-child nesting for `workspace-tree`).
 *
 * Returns `{ roots: GroupNode[], byKey: Map<string, GroupNode>, parentOf: Map<string, string>, flat: Session[] | null }`.
 */
export function deriveProjectGroups(
  sessions = [],
  {
    homeDir = '',
    groupBy = 'workspace',
    providerMap = new Map(),
    targetMap = new Map(),
    activeSessionKey = '',
    projectOrder = [],
    sessionOrderMap = {},
    customWorkspaces = [],
    hiddenWorkspaces = [],
    includeHidden = false,
  } = {},
) {
  if (groupBy === 'flat') {
    return {
      roots: [],
      byKey: new Map(),
      parentOf: new Map(),
      flat: sortSessionsInGroup(sessions, sessionOrderMap.__flat__ || []),
    }
  }

  const isWorkspaceGrouping = groupBy === 'workspace' || groupBy === 'workspace-tree'
  const hiddenSet = new Set(
    (hiddenWorkspaces || []).map((p) => normalizeWorkspacePath(p, homeDir)).filter(Boolean),
  )
  const customPaths = []
  const customSet = new Set()
  for (const raw of customWorkspaces || []) {
    const norm = normalizeWorkspacePath(raw, homeDir)
    if (!norm || customSet.has(norm)) continue
    if (!includeHidden && hiddenSet.has(norm)) continue
    customSet.add(norm)
    customPaths.push(norm)
  }

  const bucketMap = new Map()
  const createBucket = ({
    key,
    label,
    cwd = '',
    targetId = 'local',
    isUngrouped = false,
    isWebCompanion = false,
    isQuickChat = false,
    isCustom = false,
  }) => {
    const node = {
      key,
      label,
      disambiguator: '',
      cwd,
      displayPath: cwd ? abbreviateHomePath(cwd, homeDir) : '',
      targetId,
      isUngrouped,
      isWebCompanion,
      isQuickChat,
      isCustom,
      sessions: [],
      children: [],
      latestAt: 0,
      containsCurrent: false,
      containsCurrentDescendant: false,
      hasAttention: false,
      pinnedCount: 0,
      hasPinned: false,
      hasPinnedDescendant: false,
    }
    bucketMap.set(key, node)
    return node
  }

  // Register custom workspaces first so they appear even with 0 sessions
  if (isWorkspaceGrouping) {
    for (const normPath of customPaths) {
      if (!bucketMap.has(normPath)) {
        createBucket({
          key: normPath,
          label: pathBasename(normPath),
          cwd: normPath,
          targetId: 'local',
          isUngrouped: false,
          isCustom: true,
        })
      }
    }
  }

  for (const s of sessions) {
    let key
    let label
    let cwd = ''
    const targetId = s.targetId || 'local'
    let isUngrouped = false
    let isWebCompanion = false
    let isQuickChat = false

    if (groupBy === 'agent') {
      const p = providerMap.get(s.providerId)
      key = `agent:${s.providerId}`
      label = p ? p.name : s.providerId
      isWebCompanion = s.providerId === 'chatgpt-web' || Boolean(p?.capabilities?.webCompanion)
    } else if (s.workspaceOrigin?.workspace === 'quick-chat') {
      key = QUICK_CHAT_KEY
      label = '随心聊'
      isQuickChat = true
    } else {
      const projPath = canonicalProjectPath(s.cwd, homeDir)
      const p = providerMap.get(s.providerId)
      const isCompanionSession = s.providerId === 'chatgpt-web' || Boolean(p?.capabilities?.webCompanion)
      if (!projPath) {
        if (isCompanionSession) {
          key = CHATGPT_WEB_KEY
          label = p?.name || 'ChatGPT 网页'
          isWebCompanion = true
        } else {
          key = UNGROUPED_KEY
          label = '未指定项目'
          isUngrouped = true
        }
      } else {
        // Filter out hidden local workspaces from the main active workspace tree
        if (!includeHidden && targetId === 'local' && hiddenSet.has(projPath)) {
          continue
        }
        key = targetId !== 'local' ? `${targetId}:${projPath}` : projPath
        cwd = projPath
        const base = pathBasename(projPath)
        const targetLabel = targetId !== 'local' ? targetMap.get(targetId)?.name || targetId : ''
        label = targetLabel ? `${targetLabel} · ${base}` : base
      }
    }

    const g =
      bucketMap.get(key) ||
      createBucket({
        key,
        label,
        cwd,
        targetId,
        isUngrouped,
        isWebCompanion,
        isQuickChat,
        isCustom: targetId === 'local' && customSet.has(cwd),
      })

    g.sessions.push(s)
    const ts = sessionTimestamp(s)
    if (ts > g.latestAt) g.latestAt = ts
    if (s.sessionKey === activeSessionKey) g.containsCurrent = true
    if (isAttentionSession(s)) g.hasAttention = true
    if (isPinnedSession(s)) {
      g.pinnedCount += 1
      g.hasPinned = true
    }
  }

  const allGroups = [...bucketMap.values()]
  for (const g of allGroups) {
    g.sessions = sortSessionsInGroup(g.sessions, sessionOrderMap[g.key] || [])
  }

  // Disambiguate duplicate folder basenames (exact DSH path-suffix UX)
  if (isWorkspaceGrouping) {
    const byLabel = new Map()
    for (const g of allGroups) {
      if (g.isUngrouped) continue
      if (!byLabel.has(g.label)) byLabel.set(g.label, [])
      byLabel.get(g.label).push(g)
    }
    for (const dupes of byLabel.values()) {
      if (dupes.length <= 1) continue
      for (const g of dupes) {
        g.disambiguator = pathParentHint(g.cwd, homeDir)
      }
    }
  }

  const projectRank = new Map((projectOrder || []).map((k, idx) => [k, idx]))
  const customRank = new Map(customPaths.map((p, idx) => [p, idx]))
  const sortGroups = (list) =>
    list.sort((a, b) => {
      if (a.isUngrouped !== b.isUngrouped) return a.isUngrouped ? 1 : -1

      // Projects containing pinned sessions stay clearly surfaced at the top
      const aPin = Boolean(a.hasPinned || a.hasPinnedDescendant)
      const bPin = Boolean(b.hasPinned || b.hasPinnedDescendant)
      if (aPin !== bPin) return aPin ? -1 : 1

      // Keep collapsible Quick Chat bucket neatly below active project directories (unless pinned/reordered)
      const ra = projectRank.has(a.key) ? projectRank.get(a.key) : Infinity
      const rb = projectRank.has(b.key) ? projectRank.get(b.key) : Infinity
      if (ra !== rb) return ra - rb
      if (a.isQuickChat !== b.isQuickChat) return a.isQuickChat ? 1 : -1

      // Newly added empty custom workspaces surface cleanly instead of sinking to the bottom
      const aEmptyCustom = a.isCustom && a.sessions.length === 0 && a.children.length === 0 && a.latestAt === 0
      const bEmptyCustom = b.isCustom && b.sessions.length === 0 && b.children.length === 0 && b.latestAt === 0
      if (aEmptyCustom !== bEmptyCustom) return aEmptyCustom ? -1 : 1
      if (aEmptyCustom && bEmptyCustom) {
        return (customRank.get(b.key) ?? 0) - (customRank.get(a.key) ?? 0)
      }

      const diff = b.latestAt - a.latestAt
      if (diff !== 0) return diff
      return a.label.localeCompare(b.label)
    })

  const parentOf = new Map()
  let roots = allGroups

  // In `workspace-tree` mode, nest any project under its nearest ancestor project (same target)
  if (groupBy === 'workspace-tree') {
    const byTargetAndPath = new Map()
    for (const g of allGroups) {
      if (!g.isUngrouped && g.cwd) {
        byTargetAndPath.set(`${g.targetId}:${g.cwd}`, g)
      }
    }

    roots = []
    for (const g of allGroups) {
      if (g.isUngrouped || !g.cwd) {
        roots.push(g)
        continue
      }
      // Walk up path segments to find nearest registered ancestor
      let cursor = g.cwd
      let parent = null
      while (cursor.includes('/')) {
        const idx = cursor.lastIndexOf('/')
        if (idx <= 0) break
        cursor = cursor.slice(0, idx)
        const candidate = byTargetAndPath.get(`${g.targetId}:${cursor}`)
        if (candidate && candidate !== g) {
          parent = candidate
          break
        }
      }
      if (parent) {
        parent.children.push(g)
        parentOf.set(g.key, parent.key)
      } else {
        roots.push(g)
      }
    }

    // Propagate latestAt, containsCurrentDescendant, hasAttention, hasPinnedDescendant, and sort recursively
    const finalizeTree = (node) => {
      for (const child of node.children) {
        finalizeTree(child)
        if (child.latestAt > node.latestAt) node.latestAt = child.latestAt
        if (child.containsCurrent || child.containsCurrentDescendant) {
          node.containsCurrentDescendant = true
        }
        if (child.hasAttention) node.hasAttention = true
        if (child.hasPinned || child.hasPinnedDescendant) {
          node.hasPinnedDescendant = true
        }
      }
      sortGroups(node.children)
    }
    for (const r of roots) finalizeTree(r)
  }

  sortGroups(roots)
  return { roots, byKey: bucketMap, parentOf, flat: null }
}

/** Alias for `deriveProjectGroups` */
export const buildProjectTree = deriveProjectGroups

/**
 * DSH watermark slicing: returns the visible leading sessions up to `watermark`
 * plus how many sessions remain hidden behind "展开其余 N 条".
 */
export function watermarkRows(sessions = [], watermark = SESSION_WATERMARK_BASE) {
  if (!Number.isFinite(watermark) || watermark >= sessions.length) {
    return { rows: sessions, hiddenCount: 0 }
  }
  const rows = sessions.slice(0, watermark)
  return { rows, hiddenCount: sessions.length - rows.length }
}

/**
 * Smallest watermark covering all pinned sessions plus active/running/waiting sessions
 * within the first 50 rows, matching DSH `WorkspaceBrowser.tsx#requiredWatermark`.
 */
export function requiredWatermark(sessions = [], activeSessionKey = '') {
  let req = 0
  let pinnedPrefix = 0
  while (pinnedPrefix < sessions.length && isPinnedSession(sessions[pinnedPrefix])) {
    pinnedPrefix += 1
  }
  const cap = Math.min(sessions.length, SESSION_WATERMARK_AUTO_MAX)
  for (let i = 0; i < cap; i++) {
    const s = sessions[i]
    if (isPinnedSession(s) || s.sessionKey === activeSessionKey || isAttentionSession(s)) {
      req = i + 1
    }
  }
  return Math.max(req, pinnedPrefix)
}

/**
 * Extract the exact linked worktree directory (`<repo>/.worktrees/<name>`) from a cwd,
 * or return `''` if the cwd belongs to the primary checkout or non-worktree directory.
 */
export function extractWorktreePath(cwd = '') {
  const norm = normalizePosixPath(cwd)
  if (!norm) return ''
  const m = /^(.+?\/\.worktrees\/[^/]+)(?:\/.*)?$/.exec(norm)
  return m ? m[1] : ''
}

/**
 * Group a list of sessions into a parent -> child sub-topic forest based on `parentSessionKey`.
 * Preserves input ordering at the root level and attaches `{ children, runningChildren, waitingChildren }`.
 */
export function buildSessionSubtopicForest(sessions = []) {
  const byKey = new Map()
  for (const s of sessions || []) {
    if (s?.sessionKey) byKey.set(s.sessionKey, s)
  }

  const childrenMap = new Map()
  const roots = []
  for (const s of sessions || []) {
    const parentKey = s?.parentSessionKey
    if (parentKey && parentKey !== s.sessionKey && byKey.has(parentKey)) {
      if (!childrenMap.has(parentKey)) childrenMap.set(parentKey, [])
      childrenMap.get(parentKey).push(s)
    } else {
      roots.push(s)
    }
  }

  const decorate = (s, visited = new Set()) => {
    if (visited.has(s.sessionKey)) {
      return { session: s, children: [], runningChildren: 0, waitingChildren: 0, totalDescendants: 0 }
    }
    const nextVisited = new Set(visited)
    nextVisited.add(s.sessionKey)
    const kids = (childrenMap.get(s.sessionKey) || []).map((k) => decorate(k, nextVisited))
    let runningChildren = 0
    let waitingChildren = 0
    let totalDescendants = kids.length
    for (const k of kids) {
      if (k.session.status === 'running') runningChildren += 1
      if (k.session.status === 'waiting_approval' || k.session.status === 'waiting_input') {
        waitingChildren += 1
      }
      runningChildren += k.runningChildren
      waitingChildren += k.waitingChildren
      totalDescendants += k.totalDescendants
    }
    return {
      session: s,
      children: kids,
      runningChildren,
      waitingChildren,
      totalDescendants,
    }
  }

  return roots.map((r) => decorate(r))
}

/**
 * Split a project node's sessions into primary-checkout sessions + linked Git worktree buckets,
 * enriched with persisted `worktreeMetaMap` and live discovered worktrees.
 */
export function groupProjectSessionsByWorktree(
  projectPath = '',
  sessions = [],
  { worktreeMetaMap = {}, liveWorktrees = [] } = {},
) {
  const normProject = normalizePosixPath(projectPath)
  const primarySessions = []
  const wtBuckets = new Map()

  const ensureBucket = (wtPath, seed = {}) => {
    const norm = normalizePosixPath(wtPath)
    if (!norm || norm === normProject) return null
    if (!wtBuckets.has(norm)) {
      const meta = worktreeMetaMap[norm] || {}
      const folderName = pathBasename(norm)
      wtBuckets.set(norm, {
        path: norm,
        branch: seed.branch || meta.displayName || folderName,
        displayName: meta.displayName || seed.displayName || seed.branch || folderName,
        status: meta.status || seed.status || 'in-progress',
        comment: meta.comment || seed.comment || '',
        baseRef: meta.baseRef || seed.baseRef || '',
        head: seed.head || '',
        isLive: Boolean(seed.isLive),
        sessions: [],
        runningCount: 0,
        waitingCount: 0,
      })
    } else if (seed.branch || seed.head || seed.isLive) {
      const cur = wtBuckets.get(norm)
      if (seed.branch) cur.branch = seed.branch
      if (seed.head) cur.head = seed.head
      if (seed.isLive) cur.isLive = true
    }
    return wtBuckets.get(norm)
  }

  // Register live worktrees discovered by git for this repo
  for (const w of liveWorktrees || []) {
    if (!w?.path || w.isPrimary) continue
    const normW = normalizePosixPath(w.path)
    const parent = canonicalProjectPath(normW)
    if (normProject && (parent === normProject || normalizePosixPath(w.repoRoot) === normProject)) {
      ensureBucket(normW, {
        branch: w.branch,
        displayName: w.displayName,
        status: w.status,
        comment: w.comment,
        baseRef: w.baseRef,
        head: w.head,
        isLive: true,
      })
    }
  }

  // Register metadata-tracked worktrees belonging to this repo
  for (const [wtPath, meta] of Object.entries(worktreeMetaMap || {})) {
    const normW = normalizePosixPath(wtPath)
    if (normProject && (normalizePosixPath(meta?.repoRoot) === normProject || canonicalProjectPath(normW) === normProject)) {
      ensureBucket(normW, meta)
    }
  }

  // Route each session to its worktree bucket or primary checkout
  for (const s of sessions || []) {
    const wtPath = normalizePosixPath(s.worktreePath || extractWorktreePath(s.cwd))
    if (wtPath && wtPath !== normProject) {
      const b = ensureBucket(wtPath, { branch: s.worktreeBranch || s.gitInfo?.branch || '' })
      if (b) {
        b.sessions.push(s)
        if (s.status === 'running') b.runningCount += 1
        if (s.status === 'waiting_approval' || s.status === 'waiting_input') b.waitingCount += 1
        continue
      }
    }
    primarySessions.push(s)
  }

  const worktrees = [...wtBuckets.values()].sort((a, b) => {
    if (a.waitingCount !== b.waitingCount) return b.waitingCount - a.waitingCount
    if (a.runningCount !== b.runningCount) return b.runningCount - a.runningCount
    return b.sessions.length - a.sessions.length || a.displayName.localeCompare(b.displayName)
  })

  return { primarySessions, worktrees }
}
