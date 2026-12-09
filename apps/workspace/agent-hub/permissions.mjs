/**
 * Unified Permission & Execution Mode Contract shared identically across
 * Codex, Antigravity, and DSH (`agent-plugins/codex`, `agent-plugins/antigravity`,
 * `agent-plugins/dsh`), `AgentHub`, and frontend `PermissionPicker`.
 *
 * One canonical 5-level permission system with deterministic native protocol
 * mapping for every runtime — zero fragmented per-runtime permission UIs.
 */

export const UNIFIED_PERMISSION_PROVIDERS = Object.freeze(new Set(['dsh', 'codex', 'antigravity']))

export const UNIFIED_PERMISSION_PROFILES = Object.freeze([
  Object.freeze({
    id: 'default',
    name: 'Default',
    shortName: 'Default',
    description: '编辑文件与执行命令前按策略询问确认',
    tone: 'default',
  }),
  Object.freeze({
    id: 'accept-edits',
    name: 'Accept edits',
    shortName: 'Accept edits',
    description: '自动批准工作区文件编辑，执行命令仍询问',
    tone: 'safe',
  }),
  Object.freeze({
    id: 'auto',
    name: 'Auto',
    shortName: 'Auto',
    description: '自动批准编辑与安全命令，危险操作仍询问',
    tone: 'accent',
  }),
  Object.freeze({
    id: 'plan',
    name: 'Plan',
    shortName: 'Plan',
    description: '只读分析与先出方案，确认后再修改文件',
    tone: 'plan',
  }),
  Object.freeze({
    id: 'full-access',
    name: 'Full access',
    shortName: 'Full access',
    description: '解除工作区沙箱与审批限制，谨慎使用',
    tone: 'danger',
  }),
])

const VALID_PROFILE_IDS = new Set(UNIFIED_PERMISSION_PROFILES.map((p) => p.id))

export const DSH_AUTO_EDIT_TOOLS = Object.freeze(
  new Set(['edit', 'write', 'apply_patch', 'multi_edit', 'notebook_edit']),
)

export function isUnifiedPermissionProvider(providerId) {
  return UNIFIED_PERMISSION_PROVIDERS.has(String(providerId || '').trim())
}

export function normalizeUnifiedPermissionProfile(raw, fallback = 'default') {
  const clean = String(raw || '').trim().toLowerCase()
  if (VALID_PROFILE_IDS.has(clean)) return clean
  if (clean === 'danger-full-access' || clean === 'full_access' || clean === 'bypass') return 'full-access'
  if (clean === 'read-only' || clean === 'readonly') return 'plan'
  if (clean === 'accept_edits' || clean === 'acceptedits') return 'accept-edits'
  if (clean === 'never' || clean === 'on-failure') return 'auto'
  if (clean === 'on-request' || clean === 'untrusted' || clean === 'ask' || clean === 'workspace-write') {
    return 'default'
  }
  return VALID_PROFILE_IDS.has(fallback) ? fallback : 'default'
}

/**
 * Resolve an incoming config patch (`{ permissionProfile?, mode?, sandbox? }`)
 * into a canonical unified profile ID, preserving compatibility with legacy
 * `{ sandbox, mode }` patches.
 */
export function resolveUnifiedPermissionPatch(patch = {}, currentProfile = 'default') {
  const cur = normalizeUnifiedPermissionProfile(currentProfile, 'default')
  if (!patch || typeof patch !== 'object') return { changed: false, profile: cur }

  if (patch.permissionProfile !== undefined && patch.permissionProfile !== null && String(patch.permissionProfile).trim()) {
    return {
      changed: true,
      profile: normalizeUnifiedPermissionProfile(patch.permissionProfile, cur),
    }
  }

  const hasMode = patch.mode !== undefined && patch.mode !== null && String(patch.mode).trim() !== ''
  const hasSandbox = patch.sandbox !== undefined && patch.sandbox !== null && String(patch.sandbox).trim() !== ''
  if (!hasMode && !hasSandbox) return { changed: false, profile: cur }

  const rawMode = hasMode ? String(patch.mode).trim().toLowerCase() : ''
  const rawSandbox = hasSandbox ? String(patch.sandbox).trim().toLowerCase() : ''

  // Direct canonical mode IDs win immediately unless paired with an explicit danger/read-only sandbox override
  if (VALID_PROFILE_IDS.has(rawMode)) {
    if (rawSandbox === 'danger-full-access' && rawMode === 'auto') {
      return { changed: true, profile: 'full-access' }
    }
    return { changed: true, profile: rawMode }
  }

  // Legacy dual-axis mapping
  if (rawSandbox === 'danger-full-access') return { changed: true, profile: 'full-access' }
  if (rawSandbox === 'read-only') return { changed: true, profile: 'plan' }
  if (rawMode === 'never' || rawMode === 'on-failure') {
    return {
      changed: true,
      profile: cur === 'full-access' && !hasSandbox ? 'full-access' : 'auto',
    }
  }
  if (rawMode === 'on-request' || rawMode === 'untrusted' || rawMode === 'ask') {
    return { changed: true, profile: 'default' }
  }
  if (rawSandbox === 'workspace-write') {
    return {
      changed: true,
      profile: cur === 'auto' || cur === 'accept-edits' ? cur : 'default',
    }
  }

  return { changed: true, profile: normalizeUnifiedPermissionProfile(rawMode || rawSandbox, cur) }
}

/**
 * Derive a unified profile ID from a provider's native config/state snapshot.
 */
export function inferUnifiedPermissionProfile(providerId, rawConfig = {}, fallback = 'default') {
  const cur = rawConfig?.current || rawConfig || {}
  const explicit = String(cur.permissionProfile || rawConfig?.permissionProfile || '').trim().toLowerCase()
  if (VALID_PROFILE_IDS.has(explicit)) return explicit

  const mode = String(cur.mode || '').trim().toLowerCase()
  const sandbox = String(cur.sandbox || '').trim().toLowerCase()

  if (providerId === 'antigravity') {
    if (VALID_PROFILE_IDS.has(mode)) return mode
    return normalizeUnifiedPermissionProfile(mode, fallback)
  }

  if (mode === 'plan') return 'plan'
  if (mode === 'accept-edits') return 'accept-edits'
  if (mode === 'full-access' || sandbox === 'danger-full-access') return 'full-access'
  if (sandbox === 'read-only') return 'plan'
  if (mode === 'auto' || mode === 'never' || mode === 'on-failure') return 'auto'
  if (mode === 'default' || mode === 'on-request' || mode === 'untrusted' || mode === 'ask') return 'default'
  return normalizeUnifiedPermissionProfile(fallback, 'default')
}

/**
 * Translate a canonical unified permission profile into each runtime's exact
 * native protocol fields and enforcement flags.
 */
export function toNativePermission(providerId, rawProfile = 'default') {
  const profile = normalizeUnifiedPermissionProfile(rawProfile, 'default')

  if (providerId === 'dsh') {
    switch (profile) {
      case 'plan':
        return {
          profile,
          sandbox: 'read-only',
          mode: 'plan',
          approvalPolicy: 'ask',
          planMode: true,
          autoApproveEdits: false,
          nativeSummary: 'DSH · 只读沙箱 + /plan 规划模式',
        }
      case 'accept-edits':
        return {
          profile,
          sandbox: 'workspace-write',
          mode: 'accept-edits',
          approvalPolicy: 'ask',
          planMode: false,
          autoApproveEdits: true,
          nativeSummary: 'DSH · 工作区可写 + 文件编辑自动批准',
        }
      case 'auto':
        return {
          profile,
          sandbox: 'workspace-write',
          mode: 'never',
          approvalPolicy: 'never',
          planMode: false,
          autoApproveEdits: true,
          nativeSummary: 'DSH · 工作区可写 + 免审批执行',
        }
      case 'full-access':
        return {
          profile,
          sandbox: 'danger-full-access',
          mode: 'never',
          approvalPolicy: 'never',
          planMode: false,
          autoApproveEdits: true,
          nativeSummary: 'DSH · 完全访问 + 免审批执行',
        }
      case 'default':
      default:
        return {
          profile: 'default',
          sandbox: 'workspace-write',
          mode: 'on-request',
          approvalPolicy: 'ask',
          planMode: false,
          autoApproveEdits: false,
          nativeSummary: 'DSH · 工作区可写 + 按需审批',
        }
    }
  }

  if (providerId === 'codex') {
    switch (profile) {
      case 'plan':
        return {
          profile,
          sandbox: 'read-only',
          mode: 'on-request',
          approvalPolicy: 'on-request',
          autoApproveEdits: false,
          nativeSummary: 'Codex · read-only + on-request',
        }
      case 'accept-edits':
        return {
          profile,
          sandbox: 'workspace-write',
          mode: 'on-request',
          approvalPolicy: 'on-request',
          autoApproveEdits: true,
          nativeSummary: 'Codex · workspace-write + 自动批准文件改动',
        }
      case 'auto':
        return {
          profile,
          sandbox: 'workspace-write',
          mode: 'never',
          approvalPolicy: 'never',
          autoApproveEdits: true,
          nativeSummary: 'Codex · workspace-write + never',
        }
      case 'full-access':
        return {
          profile,
          sandbox: 'danger-full-access',
          mode: 'never',
          approvalPolicy: 'never',
          autoApproveEdits: true,
          nativeSummary: 'Codex · danger-full-access + never',
        }
      case 'default':
      default:
        return {
          profile: 'default',
          sandbox: 'workspace-write',
          mode: 'on-request',
          approvalPolicy: 'on-request',
          autoApproveEdits: false,
          nativeSummary: 'Codex · workspace-write + on-request',
        }
    }
  }

  if (providerId === 'antigravity') {
    switch (profile) {
      case 'plan':
        return {
          profile,
          sandbox: null,
          mode: 'plan',
          autoApproveAll: false,
          nativeSummary: 'Antigravity · ACP plan 模式',
        }
      case 'accept-edits':
        return {
          profile,
          sandbox: null,
          mode: 'accept-edits',
          autoApproveAll: false,
          nativeSummary: 'Antigravity · ACP accept-edits 模式',
        }
      case 'auto':
        return {
          profile,
          sandbox: null,
          mode: 'auto',
          autoApproveAll: false,
          nativeSummary: 'Antigravity · ACP auto 模式',
        }
      case 'full-access':
        return {
          profile,
          sandbox: null,
          mode: 'auto',
          autoApproveAll: true,
          nativeSummary: 'Antigravity · ACP auto + 自动放行权限审批',
        }
      case 'default':
      default:
        return {
          profile: 'default',
          sandbox: null,
          mode: 'default',
          autoApproveAll: false,
          nativeSummary: 'Antigravity · ACP default 模式',
        }
    }
  }

  return {
    profile,
    sandbox: null,
    mode: profile,
    nativeSummary: '',
  }
}

/**
 * Normalize a provider `getConfig` / `updateConfig` response so Codex,
 * Antigravity, and DSH expose ONE identical unified permission schema.
 */
export function applyUnifiedPermissionToConfig(
  providerId,
  rawConfig,
  { profileOverride = '', defaultProfile = 'default' } = {},
) {
  if (!rawConfig || typeof rawConfig !== 'object' || !isUnifiedPermissionProvider(providerId)) {
    return rawConfig
  }
  const profile = profileOverride
    ? normalizeUnifiedPermissionProfile(profileOverride, defaultProfile)
    : inferUnifiedPermissionProfile(providerId, rawConfig, defaultProfile)
  const native = toNativePermission(providerId, profile)
  const prevCurrent = rawConfig.current && typeof rawConfig.current === 'object' ? rawConfig.current : {}

  return {
    ...rawConfig,
    permissionUnified: true,
    permissionProfile: profile,
    mode: profile,
    sandbox: native.sandbox,
    nativePermissionSummary: native.nativeSummary,
    current: {
      ...prevCurrent,
      mode: profile,
      permissionProfile: profile,
      sandbox: native.sandbox,
    },
    modes: UNIFIED_PERMISSION_PROFILES.map((p) => ({ ...p })),
    sandboxes: [],
  }
}
