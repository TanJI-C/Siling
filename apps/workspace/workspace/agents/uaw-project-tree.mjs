/**
 * Project / Workspace Grouping, Tree Nesting, Pin Surfacing & Watermark Logic for UAW Sidebar.
 *
 * Modeled directly on DeepSeek Harness `packages/client/ui-workspace/src/client/tree.ts`
 * and `WorkspaceBrowser.tsx`:
 * - Canonicalizes project roots (folds `.worktrees/<name>` into its parent repo)
 * - Places empty / home-directory conversations into a clean `未指定项目` bucket at bottom
 * - Supports explicit `customWorkspaces` (shown even with 0 sessions) and `hiddenWorkspaces`
 *   (filtered out of the main active workspace tree)
 * - Displays pinned Agent 工作台 sessions as quick-access pins above the projects while keeping
 *   them in their original project / parent-child subtopic tree so forked sub-sessions stay visible
 * - Keeps pins ahead of other sessions in group and flat lists, including with manual ordering
 * - Disambiguates duplicate folder basenames with their shortest differing parent suffix
 * - Classifies noisy/temporary/single-session workspaces for batch cleanup
 */

export const UNGROUPED_KEY = '__ungrouped__'
export const CHATGPT_WEB_KEY = '__chatgpt_web__'
export const QUICK_CHAT_KEY = '__quick_chat__'
export const AGENT_WORKSPACE_ID = 'agents'
export const WORKSPACE_SECTION_PREFIX = '__ws__:'
export const FEATURE_GROUP_PREFIX = 'feature:'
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

export const WORKSPACE_FEATURE_META = Object.freeze({
  library: Object.freeze({
    clip: Object.freeze({ id: 'clip', label: '随手剪藏', order: 0 }),
    paper: Object.freeze({ id: 'paper', label: '论文阅读', order: 1 }),
    catalog: Object.freeze({ id: 'catalog', label: '论文库', order: 2 }),
    journal: Object.freeze({ id: 'journal', label: '具身日志', order: 3 }),
    notes: Object.freeze({ id: 'notes', label: '普通笔记', order: 4 }),
    meeting: Object.freeze({ id: 'meeting', label: '会议语音', order: 5 }),
    news: Object.freeze({ id: 'news', label: '每日资讯', order: 6 }),
    survey: Object.freeze({ id: 'survey', label: '深度调研', order: 7 }),
    search: Object.freeze({ id: 'search', label: '语义检索', order: 8 }),
    add: Object.freeze({ id: 'add', label: '新增待读', order: 9 }),
    organize: Object.freeze({ id: 'organize', label: '整理笔记', order: 10 }),
    general: Object.freeze({ id: 'general', label: '自由对话', order: 11 }),
  }),
  personal: Object.freeze({
    personal: Object.freeze({ id: 'personal', label: '管家对话', order: 0 }),
    'personal-general': Object.freeze({ id: 'personal-general', label: '自由对话', order: 1 }),
  }),
  mail: Object.freeze({
    'mail-thread': Object.freeze({ id: 'mail-thread', label: '当前邮件', order: 0 }),
    'mail-global': Object.freeze({ id: 'mail-global', label: '全邮箱助手', order: 1 }),
  }),
})

export function workspaceSectionKey(workspaceId = AGENT_WORKSPACE_ID) {
  const clean = String(workspaceId || AGENT_WORKSPACE_ID).trim().toLowerCase() || AGENT_WORKSPACE_ID
  return `${WORKSPACE_SECTION_PREFIX}${clean}`
}

export function featureGroupKey(workspaceId = '', featureId = '') {
  return `${workspaceSectionKey(workspaceId)}::${FEATURE_GROUP_PREFIX}${String(featureId || 'general').trim().toLowerCase()}`
}

export function remoteWorkspaceKey(targetId = 'local', rawPath = '') {
  const tid = String(targetId || 'local').trim() || 'local'
  const norm = normalizePosixPath(rawPath)
  if (!norm) return ''
  return tid === 'local' ? norm : `${tid}:${norm}`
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

export function resolveSessionFeature(workspaceId = '', session = null) {
  const ws = String(workspaceId || resolveSessionWorkspace(session) || '').trim().toLowerCase()
  const catalog = WORKSPACE_FEATURE_META[ws] || null
  const rawMod = String(session?.workspaceOrigin?.module || '').trim().toLowerCase()
  if (rawMod && catalog?.[rawMod]) {
    return catalog[rawMod]
  }
  const rawLabel = String(session?.workspaceOrigin?.label || '').trim()
  const wsLabel = String(getWorkspaceSectionMeta(ws, session)?.label || '').trim()
  let derivedLabel = ''
  if (rawLabel) {
    if (wsLabel && rawLabel.startsWith(`${wsLabel} · `)) {
      derivedLabel = rawLabel.slice(`${wsLabel} · `.length).trim()
    } else if (rawLabel.includes('·')) {
      derivedLabel = rawLabel.split('·').slice(1).join('·').trim()
    } else if (!wsLabel || rawLabel !== wsLabel) {
      derivedLabel = rawLabel
    }
  }
  if (rawMod) {
    return {
      id: rawMod,
      label: derivedLabel || rawMod,
      order: 50,
    }
  }
  if (ws === 'library') return catalog.general
  if (ws === 'personal') return catalog.personal
  if (ws === 'mail') return catalog['mail-global']
  return {
    id: 'general',
    label: derivedLabel || '通用对话',
    order: 90,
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

function normalizeRemoteWorkspaceList(list = []) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const targetId = String(item.targetId || '').trim()
    const path = normalizePosixPath(item.path)
    if (!targetId || targetId === 'local' || !path) continue
    const key = `${targetId}:${path}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ targetId, path })
  }
  return out
}

/**
 * Check whether a session should be visible in an explicit-workspaces-only sidebar.
 * Keeps domain workspaces (Library/Personal/Mail/Quick Chat), Web Companion (ChatGPT Web),
 * ungrouped (no-cwd/home) chats, remote SSH/WS sessions (respecting explicit/hidden remote workspaces),
 * and local sessions whose cwd belongs to an explicitly allowed workspace (or hidden workspace when `includeHidden`).
 */
export function isSessionInExplicitWorkspaces(
  session,
  {
    homeDir = '',
    customWorkspaces = [],
    defaultCwd = '',
    hiddenWorkspaces = [],
    customRemoteWorkspaces = [],
    hiddenRemoteWorkspaces = [],
    includeHidden = false,
    providerMap = null,
  } = {},
) {
  if (!session) return false
  if (resolveSessionWorkspace(session) !== AGENT_WORKSPACE_ID) return true
  const p = providerMap?.get?.(session.providerId)
  if (session.providerId === 'chatgpt-web' || Boolean(p?.capabilities?.webCompanion)) return true
  const targetId = session.targetId || 'local'
  if (targetId !== 'local') {
    const projPath = canonicalProjectPath(session.cwd, '')
    if (!projPath) return true
    const hiddenForTarget = normalizeRemoteWorkspaceList(hiddenRemoteWorkspaces)
      .filter((w) => w.targetId === targetId)
      .map((w) => w.path)
    const hiddenSet = new Set(hiddenForTarget)
    if (!includeHidden && hiddenForTarget.some((h) => isPathWithinWorkspace(projPath, h))) {
      return false
    }
    const customForTarget = normalizeRemoteWorkspaceList(customRemoteWorkspaces)
      .filter((w) => w.targetId === targetId && (includeHidden || !hiddenSet.has(w.path)))
      .map((w) => w.path)
    if (customForTarget.length === 0) return true
    const pool = includeHidden ? [...customForTarget, ...hiddenForTarget] : customForTarget
    return matchAllowedWorkspace(projPath, pool, '').matched
  }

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
 * Summarize all discovered local & remote workspaces (both active and hidden) for the Workspace Cleanup Manager.
 */
function resolveTargetMap(targetMap, targets) {
  if (targetMap instanceof Map && targetMap.size > 0) return targetMap
  const m = new Map()
  for (const t of targets || []) {
    if (t?.id) m.set(t.id, t)
  }
  return m
}

export function collectDiscoveredWorkspaces(
  sessions = [],
  {
    homeDir = '',
    customWorkspaces = [],
    defaultCwd = '',
    hiddenWorkspaces = [],
    customRemoteWorkspaces = [],
    hiddenRemoteWorkspaces = [],
    targetMap = new Map(),
    targets = [],
    explicitWorkspacesOnly = false,
  } = {},
) {
  const effectiveTargetMap = resolveTargetMap(targetMap, targets)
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

  const normCustomRemote = normalizeRemoteWorkspaceList(customRemoteWorkspaces)
  const normHiddenRemote = normalizeRemoteWorkspaceList(hiddenRemoteWorkspaces)
  const customRemoteSet = new Set(normCustomRemote.map((w) => `${w.targetId}:${w.path}`))
  const hiddenRemoteSet = new Set(normHiddenRemote.map((w) => `${w.targetId}:${w.path}`))

  const byKey = new Map()
  const ensureEntry = (path, targetId = 'local') => {
    if (!path) return null
    const tid = String(targetId || 'local').trim() || 'local'
    const isRemote = tid !== 'local'
    const workspaceKey = isRemote ? `${tid}:${path}` : path
    if (!byKey.has(workspaceKey)) {
      const targetName = isRemote ? effectiveTargetMap?.get?.(tid)?.name || tid : ''
      const base = pathBasename(path)
      byKey.set(workspaceKey, {
        workspaceKey,
        targetId: tid,
        targetName,
        isRemote,
        path,
        projectName: base,
        label: isRemote ? `${targetName} · ${base}` : base,
        displayPath: isRemote ? `${targetName}:${path}` : abbreviateHomePath(path, homeDir),
        disambiguator: '',
        sessionCount: 0,
        archivedSessionCount: 0,
        totalSessionCount: 0,
        pinnedCount: 0,
        latestAt: 0,
        isCustom: isRemote
          ? customRemoteSet.has(workspaceKey)
          : customSet.has(path) || allowedSet.has(path),
        isHidden: isRemote ? hiddenRemoteSet.has(workspaceKey) : hiddenSet.has(path),
      })
    }
    return byKey.get(workspaceKey)
  }

  for (const s of sessions || []) {
    if (resolveSessionWorkspace(s) !== AGENT_WORKSPACE_ID) continue
    const tid = s.targetId || 'local'
    const isRemote = tid !== 'local'
    const projPath = canonicalProjectPath(s.cwd, isRemote ? '' : homeDir)
    if (!projPath) continue
    let entryPath = projPath
    if (isRemote) {
      const targetCustom = normCustomRemote.filter((w) => w.targetId === tid).map((w) => w.path)
      const targetHidden = normHiddenRemote.filter((w) => w.targetId === tid).map((w) => w.path)
      if (targetCustom.length > 0) {
        const m = matchAllowedWorkspace(projPath, targetCustom, '')
        if (m.matched && m.root) entryPath = m.root
        else {
          const hm = matchAllowedWorkspace(projPath, targetHidden, '')
          if (hm.matched && hm.root) entryPath = hm.root
        }
      }
    } else if (explicitWorkspacesOnly) {
      const m = matchAllowedWorkspace(s.cwd, allowedPaths, homeDir)
      if (m.matched && m.root) {
        entryPath = m.root
      } else {
        const hm = matchAllowedWorkspace(s.cwd, [...hiddenSet], homeDir)
        if (hm.matched && hm.root) entryPath = hm.root
      }
    }
    const entry = ensureEntry(entryPath, tid)
    if (!entry) continue
    entry.totalSessionCount += 1
    if (s.archived) entry.archivedSessionCount += 1
    else entry.sessionCount += 1
    if (isPinnedSession(s) && !s.archived) entry.pinnedCount += 1
    const ts = sessionTimestamp(s)
    if (ts > entry.latestAt) entry.latestAt = ts
  }

  for (const p of customSet) ensureEntry(p, 'local')
  for (const p of allowedSet) ensureEntry(p, 'local')
  for (const p of hiddenSet) ensureEntry(p, 'local')
  for (const rw of normCustomRemote) ensureEntry(rw.path, rw.targetId)
  for (const rw of normHiddenRemote) ensureEntry(rw.path, rw.targetId)

  const all = [...byKey.values()]
  const byLabel = new Map()
  for (const item of all) {
    if (!byLabel.has(item.label)) byLabel.set(item.label, [])
    byLabel.get(item.label).push(item)
  }
  for (const dupes of byLabel.values()) {
    if (dupes.length <= 1) continue
    for (const item of dupes) {
      item.disambiguator = pathParentHint(item.path, item.isRemote ? '' : homeDir)
    }
  }

  const enriched = all.map((item) => ({
    ...item,
    classification: classifyWorkspace({
      cwd: item.path,
      label: item.projectName || item.label,
      sessionCount: item.sessionCount,
      isCustom: item.isCustom,
    }),
  }))

  const active = enriched
    .filter((w) => {
      if (w.isHidden) return false
      if (w.isRemote) return w.isCustom || w.sessionCount > 0
      return explicitWorkspacesOnly ? allowedSet.has(w.path) : w.sessionCount > 0 || w.isCustom
    })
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
 * Build directory/project buckets (local + remote SSH/WS projects, with optional
 * parent-child subdirectory nesting) for `Agent 工作台` or `directory-tree` view.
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
    customRemoteWorkspaces = [],
    hiddenRemoteWorkspaces = [],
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

  const normCustomRemote = normalizeRemoteWorkspaceList(customRemoteWorkspaces)
  const normHiddenRemote = normalizeRemoteWorkspaceList(hiddenRemoteWorkspaces)
  const hiddenRemoteByTarget = new Map()
  for (const rw of normHiddenRemote) {
    if (!hiddenRemoteByTarget.has(rw.targetId)) hiddenRemoteByTarget.set(rw.targetId, [])
    hiddenRemoteByTarget.get(rw.targetId).push(rw.path)
  }
  const hiddenRemoteKeySet = new Set(normHiddenRemote.map((w) => `${w.targetId}:${w.path}`))
  const customRemoteByTarget = new Map()
  const seedRemoteEntries = []
  const customRemoteKeySet = new Set()
  for (const rw of normCustomRemote) {
    const rk = `${rw.targetId}:${rw.path}`
    if (!includeHidden && hiddenRemoteKeySet.has(rk)) continue
    customRemoteKeySet.add(rk)
    seedRemoteEntries.push(rw)
    if (!customRemoteByTarget.has(rw.targetId)) customRemoteByTarget.set(rw.targetId, [])
    customRemoteByTarget.get(rw.targetId).push(rw.path)
  }

  const bucketMap = new Map()
  const directSessions = []
  const createBucket = ({
    key,
    label,
    projectName = '',
    cwd = '',
    targetId = 'local',
    targetName = '',
    isRemote = false,
    isUngrouped = false,
    isWebCompanion = false,
    isQuickChat = false,
    isCustom = false,
  }) => {
    const node = {
      key,
      label,
      projectName: projectName || (cwd ? pathBasename(cwd) : label),
      disambiguator: '',
      cwd,
      displayPath: cwd ? (isRemote ? cwd : abbreviateHomePath(cwd, homeDir)) : '',
      targetId,
      targetName,
      isRemote,
      workspaceId,
      isWorkspaceGroup: false,
      isFeatureGroup: false,
      featureModule: '',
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

  // Register custom/explicit local & remote workspaces first so they appear even with 0 sessions
  if (showEmptyWorkspaces) {
    for (const normPath of customPaths) {
      const scoped = scopeKey(normPath)
      if (!bucketMap.has(scoped)) {
        createBucket({
          key: scoped,
          label: pathBasename(normPath),
          projectName: pathBasename(normPath),
          cwd: normPath,
          targetId: 'local',
          isRemote: false,
          isUngrouped: false,
          isCustom: true,
        })
      }
    }
    for (const rw of seedRemoteEntries) {
      const rawKey = `${rw.targetId}:${rw.path}`
      const scoped = scopeKey(rawKey)
      if (!bucketMap.has(scoped)) {
        const targetLabel = targetMap.get(rw.targetId)?.name || rw.targetId
        const base = pathBasename(rw.path)
        createBucket({
          key: scoped,
          label: `${targetLabel} · ${base}`,
          projectName: base,
          cwd: rw.path,
          targetId: rw.targetId,
          targetName: targetLabel,
          isRemote: true,
          isUngrouped: false,
          isCustom: true,
        })
      }
    }
  }

  for (const s of sessions || []) {
    let rawKey
    let label
    let projectName = ''
    let cwd = ''
    const targetId = s.targetId || 'local'
    const isRemote = targetId !== 'local'
    const targetName = isRemote ? targetMap.get(targetId)?.name || targetId : ''
    let isUngrouped = false
    let isWebCompanion = false
    let isQuickChat = false

    if (splitQuickChat && s.workspaceOrigin?.workspace === 'quick-chat') {
      rawKey = QUICK_CHAT_KEY
      label = '随心聊'
      isQuickChat = true
    } else {
      let projPath = canonicalProjectPath(s.cwd, isRemote ? '' : homeDir)
      const p = providerMap.get(s.providerId)
      const isCompanionSession = s.providerId === 'chatgpt-web' || Boolean(p?.capabilities?.webCompanion)
      if (!projPath) {
        if (isCompanionSession) {
          rawKey = CHATGPT_WEB_KEY
          label = p?.name || 'ChatGPT 网页'
          isWebCompanion = true
        } else if (isRemote) {
          rawKey = `${targetId}:${UNGROUPED_KEY}`
          label = `${targetName} · 未指定目录`
          projectName = '未指定目录'
          isUngrouped = true
        } else {
          rawKey = UNGROUPED_KEY
          label = '未指定项目'
          isUngrouped = true
        }
      } else {
        if (!isRemote) {
          if (explicitWorkspacesOnly) {
            const matched = matchAllowedWorkspace(s.cwd, allowedPool, homeDir)
            if (!matched.matched) continue
            if (rollUpToAllowedRoot && matched.root) {
              projPath = matched.root
            }
          }
          if (!includeHidden && hiddenSet.has(projPath)) {
            continue
          }
        } else {
          const hiddenForTarget = hiddenRemoteByTarget.get(targetId) || []
          if (!includeHidden && hiddenForTarget.some((h) => isPathWithinWorkspace(projPath, h))) {
            continue
          }
          const customForTarget = customRemoteByTarget.get(targetId) || []
          if (explicitWorkspacesOnly && customForTarget.length > 0) {
            const pool = includeHidden ? [...customForTarget, ...hiddenForTarget] : customForTarget
            const matched = matchAllowedWorkspace(projPath, pool, '')
            if (!matched.matched) continue
            if (rollUpToAllowedRoot && matched.root) {
              projPath = matched.root
            }
          }
        }
        rawKey = isRemote ? `${targetId}:${projPath}` : projPath
        cwd = projPath
        const base = pathBasename(projPath)
        projectName = base
        label = isRemote ? `${targetName} · ${base}` : base
      }
    }

    const key = scopeKey(rawKey)
    const g =
      bucketMap.get(key) ||
      createBucket({
        key,
        label,
        projectName,
        cwd,
        targetId,
        targetName,
        isRemote,
        isUngrouped,
        isWebCompanion,
        isQuickChat,
        isCustom: isRemote ? customRemoteKeySet.has(rawKey) : customSet.has(cwd),
      })

    const ts = sessionTimestamp(s)
    if (ts > g.latestAt) g.latestAt = ts
    const isActivePin = isPinnedSession(s) && !s.archived
    if (workspaceId === AGENT_WORKSPACE_ID && isActivePin) {
      directSessions.push(s)
    }
    g.sessions.push(s)
    if (s.sessionKey === activeSessionKey) g.containsCurrent = true
    if (isAttentionSession(s)) g.hasAttention = true
    if (isActivePin) {
      g.pinnedCount += 1
      g.hasPinned = true
    }
  }

  for (const [key, g] of bucketMap) {
    if (!g.sessions.length && !(showEmptyWorkspaces && g.isCustom)) {
      bucketMap.delete(key)
    } else {
      g.sessions = sortSessionsInGroup(g.sessions, sessionOrderMap[key] || [])
    }
  }
  const allGroups = [...bucketMap.values()]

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
      g.disambiguator = pathParentHint(g.cwd, g.isRemote ? '' : homeDir)
    }
  }

  const projectRank = new Map((projectOrder || []).map((k, idx) => [k, idx]))
  const allCustomKeys = [
    ...customPaths.map((p) => scopeKey(p)),
    ...seedRemoteEntries.map((rw) => scopeKey(`${rw.targetId}:${rw.path}`)),
  ]
  const customRank = new Map(allCustomKeys.map((k, idx) => [k, idx]))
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
  return { roots, byKey: bucketMap, parentOf, directSessions }
}

/**
 * Build feature/module groups for domain workspaces (`Library`, `个人管家`, `邮件`, etc.),
 * partitioning sessions by the Siling feature where each conversation was started
 * (e.g. Library -> `随手剪藏`, `论文阅读`, `具身日志`, `会议语音`...) rather than local cwd.
 */
function buildFeatureGroupTree(
  sessions = [],
  {
    workspaceId = 'library',
    activeSessionKey = '',
    projectOrder = [],
    sessionOrderMap = {},
  } = {},
) {
  const bucketMap = new Map()
  for (const s of sessions || []) {
    const feat = resolveSessionFeature(workspaceId, s)
    const key = featureGroupKey(workspaceId, feat.id)
    let g = bucketMap.get(key)
    if (!g) {
      g = {
        key,
        label: feat.label,
        projectName: feat.label,
        disambiguator: '',
        cwd: '',
        displayPath: '',
        targetId: 'local',
        targetName: '',
        isRemote: false,
        workspaceId,
        isWorkspaceGroup: false,
        isFeatureGroup: true,
        featureModule: feat.id,
        featureOrder: feat.order,
        isUngrouped: false,
        isWebCompanion: false,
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

  const projectRank = new Map((projectOrder || []).map((k, idx) => [k, idx]))
  roots.sort((a, b) => {
    if (a.hasPinned !== b.hasPinned) return a.hasPinned ? -1 : 1
    const ra = projectRank.has(a.key) ? projectRank.get(a.key) : Infinity
    const rb = projectRank.has(b.key) ? projectRank.get(b.key) : Infinity
    if (ra !== rb) return ra - rb
    const diff = b.latestAt - a.latestAt
    if (diff !== 0) return diff
    if (a.featureOrder !== b.featureOrder) return a.featureOrder - b.featureOrder
    return a.label.localeCompare(b.label)
  })

  return { roots, byKey: bucketMap, parentOf: new Map() }
}

/**
 * Derive collapsible sidebar groups:
 * - `workspace` (default): Level 1 = Siling Workspaces (`Agent 工作台`, `Library`, `个人管家`, `邮件`, `随心聊`);
 *   - Inside `Agent 工作台`: pinned quick-access sessions first, followed by local and remote SSH/WS projects (which also retain their pinned sessions and parent-child subtopics).
 *   - Inside `Library`, `个人管家`, `邮件`: Level 2 = feature/module groups where each session was started
 *     (e.g. `随手剪藏`, `论文阅读`, `具身日志`, `当前邮件`, `全邮箱助手`).
 *   - Inside `随心聊`: direct sessions under `随心聊`.
 * - `workspace-tree`: Same Level 1 & domain feature grouping, with nested subdirectory tree inside `Agent 工作台`.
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
    targets = [],
    activeSessionKey = '',
    projectOrder = [],
    sessionOrderMap = {},
    customWorkspaces = [],
    defaultCwd = '',
    hiddenWorkspaces = [],
    customRemoteWorkspaces = [],
    hiddenRemoteWorkspaces = [],
    includeHidden = false,
    explicitWorkspacesOnly = false,
    showEmptyWorkspaces = true,
  } = {},
) {
  const effectiveTargetMap = resolveTargetMap(targetMap, targets)
  const effectiveInputSessions = explicitWorkspacesOnly
    ? (sessions || []).filter((s) => {
        if (resolveSessionWorkspace(s) !== AGENT_WORKSPACE_ID) return true
        return isSessionInExplicitWorkspaces(s, {
          homeDir,
          customWorkspaces,
          defaultCwd,
          hiddenWorkspaces,
          customRemoteWorkspaces,
          hiddenRemoteWorkspaces,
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
          isFeatureGroup: false,
          featureModule: '',
          isRemote: false,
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
    const { roots, byKey, parentOf } = buildDirectoryGroupTree(effectiveInputSessions, {
      homeDir,
      nestSubdirs: true,
      rollUpToAllowedRoot: false,
      splitQuickChat: true,
      providerMap,
      targetMap: effectiveTargetMap,
      activeSessionKey,
      projectOrder,
      sessionOrderMap,
      customWorkspaces,
      defaultCwd,
      hiddenWorkspaces,
      customRemoteWorkspaces,
      hiddenRemoteWorkspaces,
      includeHidden,
      explicitWorkspacesOnly,
      showEmptyWorkspaces,
      workspaceId: '',
      keyPrefix: '',
    })
    return { roots, byKey, parentOf, flat: null }
  }

  // Two-tier workspace-first grouping (`workspace` | `workspace-tree`):
  // - `Agent 工作台` -> local projects + remote SSH/WS server projects
  // - `Library`, `个人管家`, `邮件` -> feature/module groups (no project directories)
  // - `随心聊` -> direct sessions under the workspace section
  const nestSubdirs = groupBy !== 'workspace'
  const sessionsByWs = new Map()
  for (const s of effectiveInputSessions) {
    const wsId = resolveSessionWorkspace(s)
    if (!sessionsByWs.has(wsId)) sessionsByWs.set(wsId, [])
    sessionsByWs.get(wsId).push(s)
  }

  // Ensure Agent 工作台 is evaluated whenever explicit local or remote projects can surface
  const hasSeedDirs =
    showEmptyWorkspaces &&
    ((customWorkspaces || []).length > 0 ||
      normalizeRemoteWorkspaceList(customRemoteWorkspaces).length > 0 ||
      (explicitWorkspacesOnly && Boolean(defaultCwd)))
  if (hasSeedDirs && !sessionsByWs.has(AGENT_WORKSPACE_ID)) {
    sessionsByWs.set(AGENT_WORKSPACE_ID, [])
  }

  const byKey = new Map()
  const parentOf = new Map()
  const workspaceRoots = []

  for (const [wsId, wsSessions] of sessionsByWs.entries()) {
    const isAgentBase = wsId === AGENT_WORKSPACE_ID
    const isSingleFeatureWs = wsId === 'quick-chat'
    const wsKey = workspaceSectionKey(wsId)
    const wsMeta = getWorkspaceSectionMeta(wsId, wsSessions[0] || null)

    let subTree
    if (isAgentBase) {
      subTree = buildDirectoryGroupTree(wsSessions, {
        homeDir,
        nestSubdirs,
        rollUpToAllowedRoot: !nestSubdirs,
        providerMap,
        targetMap: effectiveTargetMap,
        activeSessionKey,
        projectOrder,
        sessionOrderMap,
        customWorkspaces,
        defaultCwd,
        hiddenWorkspaces,
        customRemoteWorkspaces,
        hiddenRemoteWorkspaces,
        includeHidden,
        explicitWorkspacesOnly,
        showEmptyWorkspaces,
        workspaceId: wsId,
      })
    } else if (isSingleFeatureWs) {
      subTree = { roots: [], byKey: new Map(), parentOf: new Map(), directSessions: wsSessions }
    } else {
      subTree = buildFeatureGroupTree(wsSessions, {
        workspaceId: wsId,
        activeSessionKey,
        projectOrder,
        sessionOrderMap,
      })
    }

    const directSessions = sortSessionsInGroup(subTree.directSessions, sessionOrderMap[wsKey])
    if (!subTree.roots.length && !directSessions.length) continue

    let latestAt = 0
    let containsCurrent = false
    let hasAttention = false
    const pinnedKeys = new Set()
    for (const s of directSessions) {
      latestAt = Math.max(latestAt, sessionTimestamp(s))
      if (s.sessionKey === activeSessionKey) containsCurrent = true
      if (isAttentionSession(s)) hasAttention = true
      if (isPinnedSession(s) && !s.archived) pinnedKeys.add(s.sessionKey)
    }
    const hasPinned = pinnedKeys.size > 0
    let containsCurrentDescendant = containsCurrent
    let hasPinnedDescendant = hasPinned

    for (const [k, node] of subTree.byKey.entries()) {
      byKey.set(k, node)
      for (const s of node.sessions || []) {
        if (isPinnedSession(s) && !s.archived) pinnedKeys.add(s.sessionKey)
      }
    }
    const pinnedCount = pinnedKeys.size
    for (const [childKey, pKey] of subTree.parentOf.entries()) {
      parentOf.set(childKey, pKey)
    }
    for (const child of subTree.roots) {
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
      isRemote: false,
      isWorkspaceGroup: true,
      isFeatureGroup: false,
      isUngrouped: false,
      isWebCompanion: false,
      isQuickChat: isSingleFeatureWs,
      isCustom: false,
      sessions: directSessions,
      children: subTree.roots,
      latestAt,
      containsCurrent,
      containsCurrentDescendant,
      hasAttention,
      pinnedCount,
      hasPinned,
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
 * Check whether a subtopic forest node has any descendant matching `activeSessionKey`.
 */
export function hasActiveSubtopicDescendant(node, activeSessionKey = '') {
  if (!activeSessionKey || !node?.children?.length) return false
  for (const child of node.children) {
    if (child.session?.sessionKey === activeSessionKey) return true
    if (hasActiveSubtopicDescendant(child, activeSessionKey)) return true
  }
  return false
}

/**
 * Smallest watermark covering all pinned sessions plus active/running/waiting sessions
 * within the first 50 rows, matching DSH `WorkspaceBrowser.tsx#requiredWatermark`.
 * Supports both flat `Session[]` lists and `SubtopicForestNode[]` arrays from `buildSessionSubtopicForest`.
 */
export function requiredWatermark(sessions = [], activeSessionKey = '') {
  const isForestNode = (row) => Boolean(row && typeof row === 'object' && row.session && Array.isArray(row.children))
  const rowHasPin = (row) => {
    if (isForestNode(row)) {
      return (isPinnedSession(row.session) && !row.session.archived) || (row.pinnedChildren || 0) > 0
    }
    return isPinnedSession(row)
  }
  const rowNeedsVisible = (row) => {
    if (isForestNode(row)) {
      const s = row.session
      return (
        rowHasPin(row) ||
        s?.sessionKey === activeSessionKey ||
        hasActiveSubtopicDescendant(row, activeSessionKey) ||
        isAttentionSession(s) ||
        (row.runningChildren || 0) > 0 ||
        (row.waitingChildren || 0) > 0
      )
    }
    return isPinnedSession(row) || row?.sessionKey === activeSessionKey || isAttentionSession(row)
  }

  let req = 0
  let pinnedPrefix = 0
  while (pinnedPrefix < sessions.length && rowHasPin(sessions[pinnedPrefix])) {
    pinnedPrefix += 1
  }
  const cap = Math.min(sessions.length, SESSION_WATERMARK_AUTO_MAX)
  for (let i = 0; i < cap; i++) {
    if (rowNeedsVisible(sessions[i])) {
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
 * Group a list of sessions into a 2-level root -> flat-children forest based on `parentSessionKey`.
 * Any transitive descendants (e.g. root -> branch -> sub-branch) are flattened directly under
 * their top-most visible ancestor so sidebar nesting never exceeds two levels.
 * Preserves input ordering at both root and child levels and attaches
 * `{ children, runningChildren, waitingChildren, pinnedChildren, totalDescendants }`.
 */
export function buildSessionSubtopicForest(sessions = []) {
  const list = Array.isArray(sessions) ? sessions : []
  const byKey = new Map()
  for (const s of list) {
    if (s?.sessionKey) byKey.set(s.sessionKey, s)
  }

  const rootSet = new Set()
  const roots = []
  const childrenMap = new Map()

  for (const s of list) {
    const parentKey = s?.parentSessionKey
    if (!parentKey || parentKey === s.sessionKey || !byKey.has(parentKey)) {
      if (s?.sessionKey) rootSet.add(s.sessionKey)
      roots.push(s)
    }
  }

  for (const s of list) {
    if (!s?.sessionKey || rootSet.has(s.sessionKey)) continue
    const visited = new Set([s.sessionKey])
    let cur = s.parentSessionKey
    let resolvedRoot = ''
    while (cur && byKey.has(cur)) {
      if (rootSet.has(cur)) {
        resolvedRoot = cur
        break
      }
      if (visited.has(cur)) break
      visited.add(cur)
      cur = byKey.get(cur)?.parentSessionKey
    }
    if (resolvedRoot) {
      if (!childrenMap.has(resolvedRoot)) childrenMap.set(resolvedRoot, [])
      childrenMap.get(resolvedRoot).push(s)
    } else {
      rootSet.add(s.sessionKey)
      roots.push(s)
    }
  }

  const makeLeaf = (s) => ({
    session: s,
    children: [],
    runningChildren: 0,
    waitingChildren: 0,
    pinnedChildren: 0,
    totalDescendants: 0,
  })

  return roots.map((r) => {
    const kids = (childrenMap.get(r?.sessionKey) || []).map(makeLeaf)
    let runningChildren = 0
    let waitingChildren = 0
    let pinnedChildren = 0
    for (const k of kids) {
      if (k.session.status === 'running') runningChildren += 1
      if (k.session.status === 'waiting_approval' || k.session.status === 'waiting_input') {
        waitingChildren += 1
      }
      if (isPinnedSession(k.session) && !k.session.archived) {
        pinnedChildren += 1
      }
    }
    return {
      session: r,
      children: kids,
      runningChildren,
      waitingChildren,
      pinnedChildren,
      totalDescendants: kids.length,
    }
  })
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
