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
export const AGENT_WORKSPACE_ID = 'agents'
export const WORKSPACE_SECTION_PREFIX = '__ws__:'
export const SESSION_WATERMARK_BASE = 5
export const SESSION_WATERMARK_STEP = 10
export const SESSION_WATERMARK_AUTO_MAX = 50

export const WORKSPACE_SECTION_META = Object.freeze({
  agents: Object.freeze({ id: 'agents', label: 'Agent 工作台', order: 0, tone: 'agents' }),
  library: Object.freeze({ id: 'library', label: 'Library', order: 1, tone: 'library' }),
  personal: Object.freeze({ id: 'personal', label: '个人管家', order: 2, tone: 'personal' }),
  mail: Object.freeze({ id: 'mail', label: '邮件', order: 3, tone: 'mail' }),
  'quick-chat': Object.freeze({ id: 'quick-chat', label: '随心聊', order: 4, tone: 'quick-chat' }),
})

export function workspaceSectionKey(workspaceId = AGENT_WORKSPACE_ID) {
  const clean = String(workspaceId || AGENT_WORKSPACE_ID).trim().toLowerCase() || AGENT_WORKSPACE_ID
  return `${WORKSPACE_SECTION_PREFIX}${clean}`
}

export function resolveSessionWorkspace(session) {
  const ws = String(session?.workspaceOrigin?.workspace || '').trim().toLowerCase()
  if (!ws || ws === AGENT_WORKSPACE_ID) return AGENT_WORKSPACE_ID
  return ws
}

export function getWorkspaceSectionMeta(workspaceId = AGENT_WORKSPACE_ID, sampleSession = null) {
  const clean = String(workspaceId || AGENT_WORKSPACE_ID).trim().toLowerCase() || AGENT_WORKSPACE_ID
  if (WORKSPACE_SECTION_META[clean]) return WORKSPACE_SECTION_META[clean]
  const rawLabel = String(sampleSession?.workspaceOrigin?.label || '').trim()
  const baseLabel = rawLabel ? rawLabel.split('·')[0].trim() : ''
  return {
    id: clean,
    label: baseLabel || clean,
    order: 99,
    tone: 'default',
  }
}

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

export function isPathWithinWorkspace(targetPath = '', workspaceRoot = '') {
  const normTarget = normalizePosixPath(targetPath)
  const normRoot = normalizePosixPath(workspaceRoot)
  if (!normTarget || !normRoot) return false
  if (normTarget === normRoot) return true
  if (normRoot === '/') return normTarget.startsWith('/')
  return normTarget.startsWith(`${normRoot}/`)
}

/**
 * Resolve the ordered list of explicitly allowed local workspace root paths:
 * - User-added `customWorkspaces` (excluding `hiddenWorkspaces`)
 * - Host `defaultCwd` (when provided, not equal to `homeDir`, and not in `hiddenWorkspaces`)
 */
export function resolveAllowedWorkspacePaths({
  customWorkspaces = [],
  defaultCwd = '',
  hiddenWorkspaces = [],
  homeDir = '',
  includeHidden = false,
} = {}) {
  const hiddenSet = new Set(
    (hiddenWorkspaces || []).map((p) => normalizeWorkspacePath(p, homeDir)).filter(Boolean),
  )
  const seen = new Set()
  const out = []
  const addCandidate = (raw) => {
    const norm = canonicalProjectPath(raw, homeDir)
    if (!norm || seen.has(norm)) return
    if (!includeHidden && hiddenSet.has(norm)) return
    seen.add(norm)
    out.push(norm)
  }
  for (const raw of customWorkspaces || []) addCandidate(raw)
  if (defaultCwd) addCandidate(defaultCwd)
  return out
}

/**
 * Match a local session `cwd` against explicitly allowed workspace roots.
 * - Empty `cwd` or exact `homeDir` counts as an ungrouped general chat (`matched: true, isUngrouped: true`).
 * - Exact match or subdirectory/worktree under an allowed workspace returns the deepest matching root.
 */
export function matchAllowedWorkspace(cwd = '', allowedPaths = [], homeDir = '') {
  const projPath = canonicalProjectPath(cwd, homeDir)
  if (!projPath) {
    return { matched: true, isUngrouped: true, root: '', projPath: '' }
  }
  let bestRoot = ''
  for (const rawAllowed of allowedPaths || []) {
    const allowed = canonicalProjectPath(rawAllowed, homeDir)
    if (!allowed) continue
    if (isPathWithinWorkspace(projPath, allowed) && allowed.length > bestRoot.length) {
      bestRoot = allowed
    }
  }
  if (bestRoot) {
    return { matched: true, isUngrouped: false, root: bestRoot, projPath }
  }
  return { matched: false, isUngrouped: false, root: '', projPath }
}

/**
 * Check whether a session should be visible in an explicit-workspaces-only sidebar.
 * Keeps Quick Chat, Web Companion (ChatGPT Web), remote SSH/WS targets, ungrouped (no-cwd/home) chats,
 * and local sessions whose cwd belongs to an explicitly allowed workspace (or hidden workspace when `includeHidden`).
 */
export function isSessionInExplicitWorkspaces(
  session,
  {
    homeDir = '',
    customWorkspaces = [],
    defaultCwd = '',
    hiddenWorkspaces = [],
    includeHidden = false,
    providerMap = null,
  } = {},
) {
  if (!session) return false
  if (resolveSessionWorkspace(session) !== AGENT_WORKSPACE_ID) return true
  const p = providerMap?.get?.(session.providerId)
  if (session.providerId === 'chatgpt-web' || Boolean(p?.capabilities?.webCompanion)) return true
  if ((session.targetId || 'local') !== 'local') return true

  const allowedPaths = resolveAllowedWorkspacePaths({
    customWorkspaces,
    defaultCwd,
    hiddenWorkspaces,
    homeDir,
    includeHidden,
  })
  const hiddenPaths = includeHidden
    ? (hiddenWorkspaces || []).map((x) => canonicalProjectPath(x, homeDir)).filter(Boolean)
    : []
  const pool = hiddenPaths.length ? [...allowedPaths, ...hiddenPaths] : allowedPaths
  return matchAllowedWorkspace(session.cwd, pool, homeDir).matched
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
  {
    homeDir = '',
    customWorkspaces = [],
    defaultCwd = '',
    hiddenWorkspaces = [],
    explicitWorkspacesOnly = false,
  } = {},
) {
  const customSet = new Set(
    (customWorkspaces || []).map((p) => normalizeWorkspacePath(p, homeDir)).filter(Boolean),
  )
  const hiddenSet = new Set(
    (hiddenWorkspaces || []).map((p) => normalizeWorkspacePath(p, homeDir)).filter(Boolean),
  )
  const allowedPaths = explicitWorkspacesOnly
    ? resolveAllowedWorkspacePaths({ customWorkspaces, defaultCwd, hiddenWorkspaces, homeDir })
    : []
  const allowedSet = new Set(allowedPaths)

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
        isCustom: customSet.has(path) || allowedSet.has(path),
        isHidden: hiddenSet.has(path),
      })
    }
    return byPath.get(path)
  }

  for (const s of sessions || []) {
    if ((s.targetId || 'local') !== 'local') continue
    const projPath = canonicalProjectPath(s.cwd, homeDir)
    if (!projPath) continue
    let entryPath = projPath
    if (explicitWorkspacesOnly) {
      const m = matchAllowedWorkspace(s.cwd, allowedPaths, homeDir)
      if (m.matched && m.root) {
        entryPath = m.root
      } else {
        const hm = matchAllowedWorkspace(s.cwd, [...hiddenSet], homeDir)
        if (hm.matched && hm.root) entryPath = hm.root
      }
    }
    const entry = ensureEntry(entryPath)
    if (!entry) continue
    entry.totalSessionCount += 1
    if (s.archived) entry.archivedSessionCount += 1
    else entry.sessionCount += 1
    if (isPinnedSession(s) && !s.archived) entry.pinnedCount += 1
    const ts = sessionTimestamp(s)
    if (ts > entry.latestAt) entry.latestAt = ts
  }

  for (const p of customSet) ensureEntry(p)
  for (const p of allowedSet) ensureEntry(p)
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
    .filter((w) =>
      explicitWorkspacesOnly
        ? !w.isHidden && allowedSet.has(w.path)
        : !w.isHidden && (w.sessionCount > 0 || w.isCustom),
    )
    .sort((a, b) => {
      if (!explicitWorkspacesOnly && a.classification.isTempOrScattered !== b.classification.isTempOrScattered) {
        return a.classification.isTempOrScattered ? -1 : 1
      }
      if (!explicitWorkspacesOnly && a.sessionCount !== b.sessionCount && (a.sessionCount <= 1 || b.sessionCount <= 1)) {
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
 * Build directory/project buckets (and optional parent-child subdirectory nesting)
 * for a single workspace slice or a cross-workspace directory view.
 */
function buildDirectoryGroupTree(
  sessions = [],
  {
    homeDir = '',
    nestSubdirs = true,
    rollUpToAllowedRoot = false,
    splitQuickChat = false,
    providerMap = new Map(),
    targetMap = new Map(),
    activeSessionKey = '',
    projectOrder = [],
    sessionOrderMap = {},
    customWorkspaces = [],
    defaultCwd = '',
    hiddenWorkspaces = [],
    includeHidden = false,
    explicitWorkspacesOnly = false,
    showEmptyWorkspaces = true,
    workspaceId = AGENT_WORKSPACE_ID,
    keyPrefix = '',
  } = {},
) {
  const scopeKey = (rawKey) => (keyPrefix ? `${keyPrefix}${rawKey}` : rawKey)
  const hiddenSet = new Set(
    (hiddenWorkspaces || []).map((p) => normalizeWorkspacePath(p, homeDir)).filter(Boolean),
  )
  const allowedPaths = explicitWorkspacesOnly
    ? resolveAllowedWorkspacePaths({
        customWorkspaces,
        defaultCwd,
        hiddenWorkspaces,
        homeDir,
        includeHidden,
      })
    : []
  const allowedPool =
    explicitWorkspacesOnly && includeHidden
      ? [...allowedPaths, ...[...hiddenSet].filter((p) => !allowedPaths.includes(p))]
      : allowedPaths

  const customPaths = []
  const customSet = new Set()
  const seedWorkspaces = explicitWorkspacesOnly ? allowedPaths : customWorkspaces || []
  for (const raw of seedWorkspaces) {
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
      workspaceId,
      isWorkspaceGroup: false,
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

  // Register custom/explicit workspaces first so they appear even with 0 sessions
  if (showEmptyWorkspaces) {
    for (const normPath of customPaths) {
      const scoped = scopeKey(normPath)
      if (!bucketMap.has(scoped)) {
        createBucket({
          key: scoped,
          label: pathBasename(normPath),
          cwd: normPath,
          targetId: 'local',
          isUngrouped: false,
          isCustom: true,
        })
      }
    }
  }

  for (const s of sessions || []) {
    let rawKey
    let label
    let cwd = ''
    const targetId = s.targetId || 'local'
    let isUngrouped = false
    let isWebCompanion = false
    let isQuickChat = false

    if (splitQuickChat && s.workspaceOrigin?.workspace === 'quick-chat') {
      rawKey = QUICK_CHAT_KEY
      label = '随心聊'
      isQuickChat = true
    } else {
      let projPath = canonicalProjectPath(s.cwd, homeDir)
      const p = providerMap.get(s.providerId)
      const isCompanionSession = s.providerId === 'chatgpt-web' || Boolean(p?.capabilities?.webCompanion)
      if (!projPath) {
        if (isCompanionSession) {
          rawKey = CHATGPT_WEB_KEY
          label = p?.name || 'ChatGPT 网页'
          isWebCompanion = true
        } else {
          rawKey = UNGROUPED_KEY
          label = '未指定项目'
          isUngrouped = true
        }
      } else {
        if (targetId === 'local') {
          if (explicitWorkspacesOnly) {
            const matched = matchAllowedWorkspace(s.cwd, allowedPool, homeDir)
            if (!matched.matched) continue
            // In flat `workspace` mode, roll nested subdirectories up into the explicitly added root.
            // In `workspace-tree` mode, keep nested subdirs so they appear cleanly inside their allowed root.
            if (rollUpToAllowedRoot && matched.root) {
              projPath = matched.root
            }
          }
          // Filter out hidden local workspaces from the main active workspace tree
          if (!includeHidden && hiddenSet.has(projPath)) {
            continue
          }
        }
        rawKey = targetId !== 'local' ? `${targetId}:${projPath}` : projPath
        cwd = projPath
        const base = pathBasename(projPath)
        const targetLabel = targetId !== 'local' ? targetMap.get(targetId)?.name || targetId : ''
        label = targetLabel ? `${targetLabel} · ${base}` : base
      }
    }

    const key = scopeKey(rawKey)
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
  const byLabel = new Map()
  for (const g of allGroups) {
    if (g.isUngrouped || g.isWebCompanion || g.isQuickChat) continue
    if (!byLabel.has(g.label)) byLabel.set(g.label, [])
    byLabel.get(g.label).push(g)
  }
  for (const dupes of byLabel.values()) {
    if (dupes.length <= 1) continue
    for (const g of dupes) {
      g.disambiguator = pathParentHint(g.cwd, homeDir)
    }
  }

  const projectRank = new Map((projectOrder || []).map((k, idx) => [k, idx]))
  const customRank = new Map(customPaths.map((p, idx) => [scopeKey(p), idx]))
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

  // In tree mode, nest any project under its nearest ancestor project (same target within this workspace)
  if (nestSubdirs) {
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
  return { roots, byKey: bucketMap, parentOf }
}

/**
 * Derive collapsible sidebar groups:
 * - `workspace` (default): Level 1 = App Workspace (`Agent 工作台`, `Library`, `个人管家`, `邮件`, `随心聊`),
 *   Level 2 = flat directories within each workspace.
 * - `workspace-tree`: Level 1 = App Workspace, Level 2 = nested directory tree within each workspace.
 * - `directory-tree`: Single-tier directory tree across all workspaces (with dedicated `随心聊` bucket).
 * - `agent`: Grouped by runtime provider.
 * - `flat`: Flat recency/pin-sorted session list.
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
    defaultCwd = '',
    hiddenWorkspaces = [],
    includeHidden = false,
    explicitWorkspacesOnly = false,
    showEmptyWorkspaces = true,
  } = {},
) {
  const effectiveInputSessions = explicitWorkspacesOnly
    ? (sessions || []).filter((s) => {
        if (resolveSessionWorkspace(s) !== AGENT_WORKSPACE_ID) return true
        return isSessionInExplicitWorkspaces(s, {
          homeDir,
          customWorkspaces,
          defaultCwd,
          hiddenWorkspaces,
          includeHidden,
          providerMap,
        })
      })
    : sessions || []

  if (groupBy === 'flat') {
    return {
      roots: [],
      byKey: new Map(),
      parentOf: new Map(),
      flat: sortSessionsInGroup(effectiveInputSessions, sessionOrderMap.__flat__ || []),
    }
  }

  if (groupBy === 'agent') {
    const bucketMap = new Map()
    for (const s of effectiveInputSessions) {
      const p = providerMap.get(s.providerId)
      const key = `agent:${s.providerId}`
      let g = bucketMap.get(key)
      if (!g) {
        g = {
          key,
          label: p ? p.name : s.providerId,
          disambiguator: '',
          cwd: '',
          displayPath: '',
          targetId: s.targetId || 'local',
          workspaceId: '',
          isWorkspaceGroup: false,
          isUngrouped: false,
          isWebCompanion: s.providerId === 'chatgpt-web' || Boolean(p?.capabilities?.webCompanion),
          isQuickChat: false,
          isCustom: false,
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
        bucketMap.set(key, g)
      }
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
    const roots = [...bucketMap.values()]
    for (const g of roots) {
      g.sessions = sortSessionsInGroup(g.sessions, sessionOrderMap[g.key] || [])
    }
    roots.sort((a, b) => {
      if (a.hasPinned !== b.hasPinned) return a.hasPinned ? -1 : 1
      const diff = b.latestAt - a.latestAt
      if (diff !== 0) return diff
      return a.label.localeCompare(b.label)
    })
    return { roots, byKey: bucketMap, parentOf: new Map(), flat: null }
  }

  if (groupBy === 'directory-tree') {
    const dirTree = buildDirectoryGroupTree(effectiveInputSessions, {
      homeDir,
      nestSubdirs: true,
      rollUpToAllowedRoot: false,
      splitQuickChat: true,
      providerMap,
      targetMap,
      activeSessionKey,
      projectOrder,
      sessionOrderMap,
      customWorkspaces,
      defaultCwd,
      hiddenWorkspaces,
      includeHidden,
      explicitWorkspacesOnly,
      showEmptyWorkspaces,
      workspaceId: '',
      keyPrefix: '',
    })
    return { ...dirTree, flat: null }
  }

  // Two-tier workspace-first, directory-second grouping (`workspace-tree` | `workspace`)
  const nestSubdirs = groupBy !== 'workspace'
  const sessionsByWs = new Map()
  for (const s of effectiveInputSessions) {
    const wsId = resolveSessionWorkspace(s)
    if (!sessionsByWs.has(wsId)) sessionsByWs.set(wsId, [])
    sessionsByWs.get(wsId).push(s)
  }

  // Ensure Agent 工作台 is evaluated whenever explicit/custom workspaces can surface empty directories
  const hasSeedDirs =
    showEmptyWorkspaces &&
    ((customWorkspaces || []).length > 0 || (explicitWorkspacesOnly && Boolean(defaultCwd)))
  if (hasSeedDirs && !sessionsByWs.has(AGENT_WORKSPACE_ID)) {
    sessionsByWs.set(AGENT_WORKSPACE_ID, [])
  }

  const byKey = new Map()
  const parentOf = new Map()
  const workspaceRoots = []

  for (const [wsId, wsSessions] of sessionsByWs.entries()) {
    const isAgentBase = wsId === AGENT_WORKSPACE_ID
    const wsKey = workspaceSectionKey(wsId)
    const wsMeta = getWorkspaceSectionMeta(wsId, wsSessions[0] || null)

    const dirTree = buildDirectoryGroupTree(wsSessions, {
      homeDir,
      nestSubdirs,
      rollUpToAllowedRoot: !nestSubdirs && isAgentBase,
      splitQuickChat: false,
      providerMap,
      targetMap,
      activeSessionKey,
      projectOrder,
      sessionOrderMap,
      customWorkspaces: isAgentBase ? customWorkspaces : [],
      defaultCwd: isAgentBase ? defaultCwd : '',
      hiddenWorkspaces: isAgentBase ? hiddenWorkspaces : [],
      includeHidden,
      explicitWorkspacesOnly: isAgentBase ? explicitWorkspacesOnly : false,
      showEmptyWorkspaces: isAgentBase ? showEmptyWorkspaces : false,
      workspaceId: wsId,
      // Keep raw directory keys in Agent 工作台 for saved expansion/order compatibility;
      // scope non-agent workspaces by prefix so shared directories (e.g. `Library`) never collide.
      keyPrefix: isAgentBase ? '' : `${wsKey}::`,
    })

    if (dirTree.roots.length === 0) continue

    let latestAt = 0
    let containsCurrentDescendant = false
    let hasAttention = false
    let hasPinnedDescendant = false
    let pinnedCount = 0

    for (const [k, node] of dirTree.byKey.entries()) {
      byKey.set(k, node)
      pinnedCount += node.pinnedCount || 0
    }
    for (const [childKey, pKey] of dirTree.parentOf.entries()) {
      parentOf.set(childKey, pKey)
    }
    for (const child of dirTree.roots) {
      if (child.latestAt > latestAt) latestAt = child.latestAt
      if (child.containsCurrent || child.containsCurrentDescendant) containsCurrentDescendant = true
      if (child.hasAttention) hasAttention = true
      if (child.hasPinned || child.hasPinnedDescendant) hasPinnedDescendant = true
      parentOf.set(child.key, wsKey)
    }

    const wsNode = {
      key: wsKey,
      label: wsMeta.label,
      tone: wsMeta.tone,
      workspaceOrder: wsMeta.order,
      workspaceId: wsId,
      disambiguator: '',
      cwd: '',
      displayPath: '',
      targetId: 'local',
      isWorkspaceGroup: true,
      isUngrouped: false,
      isWebCompanion: false,
      isQuickChat: wsId === 'quick-chat',
      isCustom: false,
      sessions: [],
      children: dirTree.roots,
      latestAt,
      containsCurrent: false,
      containsCurrentDescendant,
      hasAttention,
      pinnedCount,
      hasPinned: false,
      hasPinnedDescendant,
    }
    byKey.set(wsKey, wsNode)
    workspaceRoots.push(wsNode)
  }

  workspaceRoots.sort((a, b) => {
    if (a.workspaceOrder !== b.workspaceOrder) return a.workspaceOrder - b.workspaceOrder
    const diff = b.latestAt - a.latestAt
    if (diff !== 0) return diff
    return a.label.localeCompare(b.label)
  })

  return { roots: workspaceRoots, byKey, parentOf, flat: null }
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
