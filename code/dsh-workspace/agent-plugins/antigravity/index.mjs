/**
 * Cordis Plugin: `unified-agent-antigravity`
 *
 * Native Google Antigravity CLI runtime plugin speaking the official
 * `agy acp --stdio` (Agent Client Protocol JSON-RPC 2.0) + `agy usage --json`
 * over local stdio or OpenSSH tunnel (`ssh -T`).
 * Preserves native Google Account / Gemini Enterprise / AI Ultra authentication,
 * real quota buckets, live model/thought_level/mode configOptions, native
 * sessions, slash commands, and interactive permission approvals.
 */

import { execFile } from 'node:child_process'
import { access, readFile, stat } from 'node:fs/promises'
import { constants as fsConstants, existsSync, watch as fsWatch } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { normalizeQuotaBucket, normalizeTurn } from '../../agent-hub/contract.mjs'
import { enrichedEnv, JsonRpcClient, shellQuote, spawnStdioProcess } from '../../agent-hub/jsonrpc.mjs'
import {
  applyUnifiedPermissionToConfig,
  resolveUnifiedPermissionPatch,
  toNativePermission,
} from '../../agent-hub/permissions.mjs'

const execFileAsync = promisify(execFile)

export const name = 'unified-agent-antigravity'
export const inject = ['agentHub']

async function isExecutable(filePath) {
  if (!filePath) return false
  try {
    await access(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

async function detectDefaultAppDataDir() {
  // Official Antigravity Desktop / IDE stores native conversations under `~/.gemini/antigravity`,
  // whereas bare `agy acp` defaults to `~/.gemini/antigravity-cli`. Prefer the shared native
  // `antigravity` directory when present so existing IDE sessions and new UAW sessions stay unified.
  try {
    const convStat = await stat(join(homedir(), '.gemini', 'antigravity', 'conversations'))
    if (convStat.isDirectory()) return 'antigravity'
  } catch {
    // Fall back to checking brain directory
  }
  try {
    const brainStat = await stat(join(homedir(), '.gemini', 'antigravity', 'brain'))
    if (brainStat.isDirectory()) return 'antigravity'
  } catch {
    // Fall back to CLI default (`antigravity-cli`)
  }
  return ''
}

export async function discoverAgyBinary(overridePath = '') {
  if (overridePath && (await isExecutable(overridePath))) return overridePath

  const defaultLocal = join(homedir(), '.local', 'bin', 'agy')
  if (await isExecutable(defaultLocal)) return defaultLocal

  try {
    const { stdout } = await execFileAsync('which', ['agy'], { env: enrichedEnv(), timeout: 3000 })
    const found = stdout.trim().split(/\r?\n/)[0]
    if (found && (await isExecutable(found))) return found
  } catch {
    // Not in PATH
  }
  return ''
}

/**
 * Build official ACP `McpServerStdio[]` entries (`env` as `{ name, value }[]`)
 * for local `session/new`, `session/load`, `session/resume`, and `session/fork`.
 */
export function buildAcpMcpServers(spec) {
  if (!spec || typeof spec !== 'object') return []
  const serverName = String(spec.name || '').trim()
  const command = String(spec.command || '').trim()
  const serverArgs = Array.isArray(spec.args) ? spec.args.map((a) => String(a)) : null
  if (!serverName || !command || !serverArgs) return []
  const env = []
  if (spec.env && typeof spec.env === 'object') {
    for (const [k, v] of Object.entries(spec.env)) {
      if (!k || v === undefined || v === null) continue
      env.push({ name: String(k), value: String(v) })
    }
  }
  return [
    {
      name: serverName,
      command,
      args: serverArgs,
      env,
    },
  ]
}

function parseAgyUsageJson(raw) {
  let obj
  try {
    obj = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch {
    return null
  }
  const groups = obj?.command?.data?.groups
  const buckets = []
  if (Array.isArray(groups)) {
    for (const g of groups) {
      for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
        const rem = typeof b.remaining_fraction === 'number' ? b.remaining_fraction * 100 : null
        const resetTime = b.reset_time && !String(b.reset_time).startsWith('1970-') ? b.reset_time : null
        buckets.push(
          normalizeQuotaBucket({
            id: b.id || `${g.name}-${b.window}`,
            group: g.name || 'Antigravity',
            name: b.name || b.window || 'Quota',
            window: b.window || '',
            remainingPercent: rem,
            resetsAt: resetTime,
            description: b.description || '',
          }),
        )
      }
    }
  }
  return {
    source: 'antigravity:agy usage --json',
    description: obj?.command?.data?.description || '',
    status: obj?.status || 'SUCCESS',
    buckets,
    updatedAt: new Date().toISOString(),
  }
}

function normalizeAcpStatus(raw) {
  const s = String(raw || '').toLowerCase()
  if (s === 'in_progress' || s === 'pending' || s === 'running') return 'running'
  if (s === 'failed' || s === 'error') return 'failed'
  if (s === 'cancelled' || s === 'canceled') return 'interrupted'
  return 'completed'
}

/**
 * Determine whether an Antigravity conversation summary / ACP session record
 * belongs to an agent-spawned subagent or swarm worker rather than a top-level
 * user conversation.
 */
export function isAntigravitySubagentSession(row) {
  if (!row || typeof row !== 'object') return false
  const meta = row._meta && typeof row._meta === 'object' ? row._meta : null
  const agyMeta = meta?.antigravity && typeof meta.antigravity === 'object' ? meta.antigravity : null
  const parentId =
    row.parent_conversation_id ??
    row.parentConversationId ??
    row.parentSessionId ??
    row.parent_id ??
    meta?.parentConversationId ??
    meta?.parentSessionId ??
    agyMeta?.parentConversationId ??
    agyMeta?.parentSessionId ??
    ''
  if (String(parentId || '').trim()) return true

  const depthRaw =
    row.nesting_depth ??
    row.nestingDepth ??
    meta?.nestingDepth ??
    agyMeta?.nestingDepth ??
    0
  if (Number(depthRaw) > 0) return true

  const agentName =
    row.agent_name ??
    row.agentName ??
    meta?.agentName ??
    agyMeta?.agentName ??
    ''
  if (String(agentName || '').trim()) return true

  if (row.isSubagent === true || meta?.isSubagent === true || agyMeta?.isSubagent === true) {
    return true
  }
  return false
}

function extractAcpContentText(content) {
  if (!content) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(extractAcpContentText).filter(Boolean).join('\n')
  }
  if (content.type === 'text' && typeof content.text === 'string') return content.text
  if (content.type === 'content' && content.content) return extractAcpContentText(content.content)
  if (content.type === 'diff') {
    const path = content.path || ''
    return `Diff (${path}):\n${content.newText || ''}`
  }
  if (content.type === 'terminal') return `[terminal: ${content.terminalId || ''}]`
  return ''
}

function extractAcpToolDiffs(content) {
  const list = Array.isArray(content) ? content : content ? [content] : []
  const changes = []
  for (const c of list) {
    if (c?.type === 'diff' && c.path) {
      const oldLines = String(c.oldText ?? '').split(/\r?\n/)
      const newLines = String(c.newText ?? '').split(/\r?\n/)
      const diffText = [
        `--- a/${c.path}`,
        `+++ b/${c.path}`,
        ...oldLines.filter(Boolean).map((l) => `-${l}`),
        ...newLines.filter(Boolean).map((l) => `+${l}`),
      ].join('\n')
      changes.push({
        path: c.path,
        kind: c.oldText ? 'modify' : 'add',
        diff: diffText,
        additions: newLines.filter(Boolean).length,
        deletions: oldLines.filter(Boolean).length,
      })
    }
  }
  return changes
}

function parseAcpConfigOptions(configOptions = [], modelsPayload = null, modesPayload = null, fallbackModels = []) {
  const optById = new Map()
  for (const opt of Array.isArray(configOptions) ? configOptions : []) {
    if (opt?.id) optById.set(opt.id, opt)
  }

  const modelOpt = optById.get('model')
  const thoughtOpt = optById.get('thought_level')
  const modeOpt = optById.get('mode')

  let models = []
  if (modelOpt && Array.isArray(modelOpt.options)) {
    models = modelOpt.options.map((o) => ({
      id: o.value,
      name: o.name || o.value,
      description: o.description || '',
    }))
  } else if (Array.isArray(modelsPayload?.availableModels)) {
    models = modelsPayload.availableModels.map((m) => ({
      id: m.modelId,
      name: m.name || m.modelId,
      description: m.description || '',
    }))
  } else if (fallbackModels.length) {
    models = fallbackModels
  }

  const efforts = thoughtOpt && Array.isArray(thoughtOpt.options)
    ? thoughtOpt.options.map((o) => ({ id: o.value, label: o.name || o.value, description: o.description || '' }))
    : [
        { id: 'low', label: 'Low' },
        { id: 'medium', label: 'Medium' },
        { id: 'high', label: 'High' },
        { id: 'xhigh', label: 'Extra' },
      ]

  const modes = modeOpt && Array.isArray(modeOpt.options)
    ? modeOpt.options.map((o) => ({ id: o.value, name: o.name || o.value, description: o.description || '' }))
    : Array.isArray(modesPayload?.availableModes)
      ? modesPayload.availableModes.map((m) => ({ id: m.id, name: m.name || m.id, description: m.description || '' }))
      : [
          { id: 'default', name: 'Default', description: 'Ask before edits and commands, per your permission settings.' },
          { id: 'accept-edits', name: 'Accept edits', description: 'Approve file edits in the workspace without asking.' },
          { id: 'auto', name: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
          { id: 'plan', name: 'Plan', description: 'Plan carefully before executing a task.' },
        ]

  return {
    source: 'antigravity:acp/configOptions',
    current: {
      model: modelOpt?.currentValue || modelsPayload?.currentModelId || models[0]?.id || '',
      effort: thoughtOpt?.currentValue || 'high',
      mode: modeOpt?.currentValue || modesPayload?.currentModeId || 'default',
      sandbox: null,
    },
    models,
    efforts,
    modes,
    sandboxes: [],
    rawConfigOptions: configOptions,
  }
}

export class AntigravityProvider {
  constructor(config = {}) {
    this.id = 'antigravity'
    this.name = 'Antigravity'
    this.shortName = 'Antigravity'
    this.badge = 'AGY'
    this.accent = '#4f7cff'
    this.description = 'Google Antigravity 原生 CLI (`agy acp` JSON-RPC 2.0)，保留 Google AI Ultra / Enterprise 账号、实时配额、多模型与交互审批。'
    this.protocol = 'acp/jsonrpc-2.0'
    this.binaryOverride = config.binary || process.env.UAW_AGY_BIN || ''
    this.appDataDir = config.appDataDir || process.env.UAW_AGY_APP_DATA_DIR || ''
    this.localSessionDbPath = config.localSessionDbPath || ''
    this.resolvedLocalAppDataDir = ''
    this.hostApi = null

    this.capabilities = {
      sessionList: true,
      sessionResume: true,
      sessionFork: true,
      sessionForkAtTurn: false,
      turnRevert: false,
      sessionRename: 'overlay', // ACP does not expose a native rename RPC
      sessionArchive: 'overlay', // ACP does not expose a native archive RPC
      sessionCompact: true,
      streaming: true,
      interrupt: true,
      steerWhileRunning: false,
      interactiveApproval: true,
      userInputRequests: false,
      reasoningStream: true,
      toolCallStream: true,
      diffView: true,
      planView: true,
      imageAttachments: true,
      fileReferences: true,
      modelSelection: true,
      reasoningEffortSelection: true,
      executionModeSelection: true,
      sandboxSelection: false,
      quotaTracking: true,
      accountStatus: true,
      slashCommands: true,
      remoteSsh: true,
      remoteWs: false,
    }

    this.syncContract = [
      { field: 'account', label: 'Google 账号与订阅层级', mode: 'read_only', source: 'acp:initialize + _meta.antigravity.tier' },
      { field: 'quota', label: '模型组配额与重置周期', mode: 'read_only', source: 'agy usage --json' },
      { field: 'model', label: '模型选择 (Gemini/Claude)', mode: 'bidirectional', source: 'acp:session/set_config_option' },
      { field: 'effort', label: 'Thinking Level', mode: 'bidirectional', source: 'acp:session/set_config_option' },
      { field: 'mode', label: '执行模式 (default/accept-edits/auto/plan)', mode: 'bidirectional', source: 'acp:session/set_config_option' },
      { field: 'sessions', label: '原生会话发现与恢复', mode: 'bidirectional', source: 'acp:session/list + session/load + session/fork' },
      { field: 'rename_archive', label: '会话重命名与归档', mode: 'overlay', source: 'UAW Overlay Store（ACP 暂无原生 RPC）' },
    ]

    this.connections = new Map()
    this.pendingPermissions = new Map()
    /** @type {Map<string, object>} `${targetId}:${sessionId}` -> session state */
    this.sessions = new Map()
    /** @type {Map<string, { title: string, cwd: string, updatedAt: string | null }>} */
    this.sessionMetaCache = new Map()
    this.resolvedLocalBinary = ''
    this.localVersion = ''
    this.cachedFallbackModels = []
    this.cachedTier = null
    this.defaultConfig = { model: '', effort: 'high', mode: 'default' }
    this._quotaCache = new Map()
    this._quotaInFlight = new Map()
    const envIdle = Number(process.env.UAW_AGENT_IDLE_TIMEOUT_MS)
    this.idleTimeoutMs =
      typeof config.idleTimeoutMs === 'number'
        ? Math.max(0, config.idleTimeoutMs)
        : Number.isFinite(envIdle) && envIdle >= 0
          ? envIdle
          : 120_000
    this._idleSweepTimer = null
  }

  _hasReadyConnection(targetId = 'local') {
    const c = this.connections.get(targetId)
    return Boolean(c && c.ready && c.rpc && !c.rpc.closed)
  }

  _touchConnection(targetId = 'local') {
    const c = this.connections.get(targetId)
    if (c) c.lastActivityAt = Date.now()
  }

  _ensureIdleSweeper() {
    if (this.idleTimeoutMs <= 0 || this._idleSweepTimer) return
    const interval = Math.min(30_000, Math.max(5_000, Math.floor(this.idleTimeoutMs / 2)))
    this._idleSweepTimer = setInterval(() => this._sweepIdleConnections(), interval)
    this._idleSweepTimer.unref?.()
  }

  _hasBusyWork(targetId) {
    for (const [sKey, st] of this.sessions.entries()) {
      if (sKey.startsWith(`${targetId}:`) && (st?.activeTurnId || st?.replayCollector)) return true
    }
    for (const req of this.pendingPermissions.values()) {
      if (req.targetId === targetId) return true
    }
    return false
  }

  _sweepIdleConnections() {
    if (this.idleTimeoutMs <= 0) return
    const now = Date.now()
    for (const [targetId, conn] of [...this.connections.entries()]) {
      if (!conn || !conn.ready) continue
      if (this._hasBusyWork(targetId)) {
        conn.lastActivityAt = now
        continue
      }
      const idleFor = now - (conn.lastActivityAt || conn.connectedAt || now)
      if (idleFor >= this.idleTimeoutMs) {
        this.connections.delete(targetId)
        try { conn.rpc?.close() } catch {}
        try { conn.proc?.kill?.() } catch {}
        this.hostApi?.logDiagnostic('info', `[${targetId}] Hibernated idle agy acp after ${Math.round(idleFor / 1000)}s`)
      }
    }
    if (this.connections.size === 0 && this._idleSweepTimer) {
      clearInterval(this._idleSweepTimer)
      this._idleSweepTimer = null
    }
  }

  _canUseLocalDiskFastPath(targetId) {
    if (targetId !== 'local' || this.binaryOverride || this.appDataDir || this._hasReadyConnection(targetId)) {
      return false
    }
    const target = this.hostApi?.getTarget?.(targetId)
    return !target || target.kind === 'local'
  }

  _canUseLocalSessionDbFastPath(targetId) {
    if (targetId !== 'local' || this.binaryOverride || this.appDataDir) {
      return false
    }
    const target = this.hostApi?.getTarget?.(targetId)
    return !target || target.kind === 'local'
  }

  watchSessions(onChange) {
    if (typeof onChange !== 'function' || this.binaryOverride || this.appDataDir) return () => {}
    const agyDir = join(homedir(), '.gemini', 'antigravity')
    if (!existsSync(agyDir)) return () => {}
    let watcher = null
    let debounceTimer = null
    let maxWaitTimer = null
    let closed = false

    const fire = () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      if (maxWaitTimer) {
        clearTimeout(maxWaitTimer)
        maxWaitTimer = null
      }
      if (!closed) onChange({ targetId: 'local' })
    }

    const schedule = () => {
      if (closed) return
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(fire, 350)
      debounceTimer.unref?.()
      if (!maxWaitTimer) {
        maxWaitTimer = setTimeout(fire, 1000)
        maxWaitTimer.unref?.()
      }
    }

    try {
      watcher = fsWatch(agyDir, { persistent: false }, (_eventType, filename) => {
        if (closed) return
        const name = filename ? String(filename) : ''
        if (name && !/^conversation_summaries\.db(-wal|-journal)?$/.test(name)) return
        schedule()
      })
      watcher.on?.('error', () => {})
    } catch {
      return () => {}
    }

    return () => {
      closed = true
      if (debounceTimer) clearTimeout(debounceTimer)
      if (maxWaitTimer) clearTimeout(maxWaitTimer)
      debounceTimer = null
      maxWaitTimer = null
      try { watcher?.close() } catch {}
      watcher = null
    }
  }

  async _readLocalStatusFast() {
    if (!this.resolvedLocalBinary) {
      this.resolvedLocalBinary = await discoverAgyBinary(this.binaryOverride)
    }
    if (!this.resolvedLocalBinary) return null
    const agyDir = join(homedir(), '.gemini', 'antigravity')
    const hasState =
      existsSync(join(agyDir, 'installation_id')) ||
      existsSync(join(agyDir, 'antigravity_state.pbtxt')) ||
      existsSync(join(agyDir, 'conversation_summaries.db'))
    if (!hasState) return null
    const cachedQuota = this._quotaCache.get('local')?.data
    const quotaOk = Boolean(cachedQuota && cachedQuota.status === 'SUCCESS')
    return {
      state: 'ready',
      available: true,
      authenticated: true,
      version: this.localVersion || 'acp',
      binary: this.resolvedLocalBinary,
      account: {
        type: 'google',
        planType: this.cachedTier?.name || (quotaOk ? 'Google Account (已登录)' : 'Google Account'),
        tierId: this.cachedTier?.id || '',
        authMethods: ['google'],
      },
      transport: 'local',
      pid: null,
      hibernated: true,
    }
  }

  async _readLocalSessionsFast({ workspacePaths = null, dbPath = '' } = {}) {
    const resolvedDbPath =
      dbPath || this.localSessionDbPath || join(homedir(), '.gemini', 'antigravity', 'conversation_summaries.db')
    if (!existsSync(resolvedDbPath)) return null
    let db = null
    try {
      const { DatabaseSync } = await import('node:sqlite')
      db = new DatabaseSync(resolvedDbPath, { readOnly: true })
      const colInfo = db.prepare('PRAGMA table_info(conversation_summaries)').all()
      const cols = new Set(colInfo.map((c) => String(c?.name || '').toLowerCase()))
      const hasParentsTable = Boolean(
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents' LIMIT 1")
          .get(),
      )

      const selectCols = [
        'conversation_id',
        'title',
        'substr(preview, 1, 260) AS preview',
        'last_modified_time',
        'workspace_uris',
      ]
      if (cols.has('status')) selectCols.push('status')
      if (cols.has('app_data_dir')) selectCols.push('app_data_dir')

      const whereClauses = []
      if (cols.has('app_data_dir')) {
        whereClauses.push("(app_data_dir = 'antigravity' OR app_data_dir = '' OR app_data_dir IS NULL)")
      }
      // Exclude Antigravity subagents and swarm workers (mirroring native `agy acp` session/list)
      if (cols.has('parent_conversation_id')) {
        selectCols.push('parent_conversation_id')
        whereClauses.push("(parent_conversation_id IS NULL OR TRIM(parent_conversation_id) = '')")
      }
      if (cols.has('nesting_depth')) {
        selectCols.push('nesting_depth')
        whereClauses.push('(nesting_depth IS NULL OR nesting_depth <= 0)')
      }
      if (cols.has('agent_name')) {
        selectCols.push('agent_name')
        whereClauses.push("(agent_name IS NULL OR TRIM(agent_name) = '')")
      }
      if (hasParentsTable) {
        whereClauses.push(
          'NOT EXISTS (SELECT 1 FROM conversation_parents cp WHERE cp.conversation_id = conversation_summaries.conversation_id)',
        )
      }

      const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : ''
      const rows = db
        .prepare(`
          SELECT ${selectCols.join(', ')}
          FROM conversation_summaries
          ${whereSql}
          ORDER BY last_modified_time DESC
          LIMIT 400
        `)
        .all()
      const normWorkspaces = Array.isArray(workspacePaths)
        ? [...new Set(workspacePaths.map((p) => String(p || '').trim().replace(/\/+$/, '')).filter(Boolean))]
        : []
      const filterByWorkspaces = Array.isArray(workspacePaths)
      const home = homedir().replace(/\/+$/, '')
      const out = []
      for (const r of rows) {
        if (isAntigravitySubagentSession(r)) continue
        let cwd = ''
        if (r.workspace_uris) {
          try {
            const uris = JSON.parse(r.workspace_uris)
            if (Array.isArray(uris) && uris.length > 0 && typeof uris[0] === 'string') {
              cwd = uris[0].startsWith('file://') ? fileURLToPath(uris[0]) : uris[0]
            }
          } catch {
            // Ignore malformed workspace_uris
          }
        }
        const title = r.title || 'Antigravity 会话'
        let updatedAt = null
        if (r.last_modified_time) {
          const ts = Date.parse(String(r.last_modified_time).replace(' ', 'T'))
          updatedAt = Number.isFinite(ts) ? new Date(ts).toISOString() : String(r.last_modified_time)
        }
        this.sessionMetaCache.set(this._sKey('local', r.conversation_id), { title, cwd, updatedAt })

        if (filterByWorkspaces) {
          const normCwd = String(cwd || '').trim().replace(/\/+$/, '')
          const matches =
            !normCwd ||
            (home && normCwd === home) ||
            normWorkspaces.some((wp) => normCwd === wp || (wp === '/' ? normCwd.startsWith('/') : normCwd.startsWith(`${wp}/`)))
          if (!matches) continue
        }

        const liveState = this.sessions.get(this._sKey('local', r.conversation_id))
        out.push({
          nativeSessionId: r.conversation_id,
          targetId: 'local',
          title,
          preview: r.preview || '',
          cwd,
          createdAt: updatedAt,
          updatedAt,
          status: liveState?.activeTurnId ? 'running' : 'idle',
          source: 'antigravity-acp',
          archivedNative: false,
        })
      }
      return out
    } catch {
      return null
    } finally {
      try { db?.close() } catch {}
    }
  }

  async init(hostApi) {
    this.hostApi = hostApi
    this.resolvedLocalBinary = await discoverAgyBinary(this.binaryOverride)
    if (this.resolvedLocalBinary) {
      try {
        const { stdout } = await execFileAsync(this.resolvedLocalBinary, ['--version'], {
          env: enrichedEnv(),
          timeout: 4000,
        })
        this.localVersion = stdout.trim()
      } catch {
        this.localVersion = ''
      }
    }
  }

  async dispose() {
    if (this._idleSweepTimer) {
      clearInterval(this._idleSweepTimer)
      this._idleSweepTimer = null
    }
    for (const req of this.pendingPermissions.values()) {
      req.reject(new Error('Antigravity plugin disposed'))
    }
    this.pendingPermissions.clear()
    for (const conn of this.connections.values()) {
      conn.rpc?.close()
      conn.proc?.kill?.()
    }
    this.connections.clear()
  }

  _sKey(targetId, sessionId) {
    return `${targetId}:${sessionId}`
  }

  async _ensureConnection(targetId = 'local') {
    const existing = this.connections.get(targetId)
    if (existing && existing.ready && !existing.rpc.closed) {
      existing.lastActivityAt = Date.now()
      return existing
    }
    if (existing?.connecting) {
      return existing.connecting
    }

    const target = this.hostApi?.getTarget?.(targetId) || { id: 'local', kind: 'local' }
    if (target.kind === 'ws') {
      throw new Error('Antigravity CLI 当前支持本机 (local) 与远程 SSH (ssh) 目标，暂不支持直接 WebSocket')
    }

    const placeholder = { connecting: null, rpc: { closed: false }, proc: null, ready: false }
    this.connections.set(targetId, placeholder)

    const connecting = (async () => {
      let binaryUsed = ''
      if (target.kind === 'local') {
        if (!this.resolvedLocalBinary) {
          this.resolvedLocalBinary = await discoverAgyBinary(this.binaryOverride)
        }
        if (!this.resolvedLocalBinary) {
          throw new Error('未在本机检测到 agy 可执行文件（可通过官方命令 curl -fsSL https://antigravity.google/cli/install.sh | bash 安装）')
        }
        binaryUsed = this.resolvedLocalBinary
      } else {
        binaryUsed = target.agyBin || 'agy'
      }

      const acpArgs = ['acp', '--stdio']
      let effectiveAppDataDir = this.appDataDir
      if (!effectiveAppDataDir && target.kind === 'local') {
        if (!this.resolvedLocalAppDataDir) {
          this.resolvedLocalAppDataDir = await detectDefaultAppDataDir()
        }
        effectiveAppDataDir = this.resolvedLocalAppDataDir
      } else if (target.kind === 'ssh' && target.agyAppDataDir) {
        effectiveAppDataDir = target.agyAppDataDir
      }
      if (effectiveAppDataDir) acpArgs.push('--app-data-dir', effectiveAppDataDir)
      // Spawn local `agy acp` from homedir() so unbound conversations without a saved workspace
      // do not falsely inherit the DSH launcher's project directory in `session/list`.
      const proc = spawnStdioProcess({
        target,
        command: binaryUsed,
        args: acpArgs,
        cwd: target.kind === 'local' ? homedir() : undefined,
      })
      const rpc = new JsonRpcClient({ label: `antigravity:${targetId}` })
      rpc.attachStreams(proc.stdout, proc.stdin, proc.stderr, () => proc.kill())

      const conn = {
        targetId,
        target,
        rpc,
        proc,
        binaryUsed,
        ready: false,
        initResult: null,
        loadedSessions: new Set(),
        connectedAt: Date.now(),
        lastActivityAt: Date.now(),
      }
      this.connections.set(targetId, conn)

      rpc.on('notification', (method, params) => this._handleNotification(targetId, method, params))
      rpc.onServerRequest((method, params, id) => this._handleServerRequest(targetId, method, params, id))
      rpc.on('stderr', (line) => {
        if (/error|warn|fail|panic/i.test(line)) {
          this.hostApi?.logDiagnostic('warn', `[${targetId}] ${line}`)
        }
      })
      rpc.on('close', (err) => {
        if (this.connections.get(targetId) === conn) {
          this.connections.delete(targetId)
        }
        for (const [reqId, pending] of this.pendingPermissions.entries()) {
          if (pending.targetId === targetId) {
            this.pendingPermissions.delete(reqId)
            this.hostApi?.resolvePendingRequest(reqId, { cancelled: true, reason: 'connection_closed' })
            pending.reject(err)
          }
        }
        this.hostApi?.logDiagnostic('info', `[${targetId}] agy acp closed: ${err?.message || 'closed'}`)
      })

      const initResult = await rpc.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'unified-agent-workspace', version: '0.1.0' },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      })
      conn.initResult = initResult
      conn.ready = true
      conn.lastActivityAt = Date.now()
      this._ensureIdleSweeper()
      this.hostApi?.logDiagnostic(
        'info',
        `[${targetId}] Connected to ${initResult?.agentInfo?.name || 'Antigravity ACP'} v${initResult?.agentInfo?.version || ''}`,
      )
      return conn
    })()

    placeholder.connecting = connecting
    try {
      return await connecting
    } catch (err) {
      if (this.connections.get(targetId) === placeholder) this.connections.delete(targetId)
      throw err
    }
  }

  _handleNotification(targetId, method, params = {}) {
    this._touchConnection(targetId)
    if (method !== 'session/update') return
    const sessionId = params?.sessionId
    const update = params?.update
    if (!sessionId || !update || typeof update !== 'object') return

    const sKey = this._sKey(targetId, sessionId)
    const state = this.sessions.get(sKey) || {
      cwd: '',
      title: 'Antigravity 会话',
      activeTurnId: null,
      replayCollector: null,
      commands: [],
      config: null,
      turns: [],
    }
    this.sessions.set(sKey, state)

    const kind = update.sessionUpdate

    // If we are currently inside `session/load` replay, accumulate into replayCollector
    if (state.replayCollector) {
      this._collectReplayUpdate(state.replayCollector, update)
      if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
        state.config = parseAcpConfigOptions(update.configOptions, null, null, this.cachedFallbackModels)
      } else if (kind === 'available_commands_update' && Array.isArray(update.availableCommands)) {
        state.commands = update.availableCommands
      } else if (kind === 'session_info_update' && update.title) {
        state.title = update.title
      }
      return
    }

    const turnId = state.activeTurnId || 'turn-live'

    switch (kind) {
      case 'agent_message_chunk': {
        const delta = extractAcpContentText(update.content)
        if (!delta) return
        if (!state.activeMsgItemId) state.activeMsgItemId = `${turnId}-msg-${Date.now()}`
        this.hostApi?.emitSessionEvent(targetId, sessionId, {
          type: 'item.delta',
          turnId,
          itemId: state.activeMsgItemId,
          itemType: 'assistant_message',
          field: 'text',
          delta,
        })
        break
      }
      case 'agent_thought_chunk': {
        const delta = extractAcpContentText(update.content)
        if (!delta) return
        if (!state.activeThoughtItemId) state.activeThoughtItemId = `${turnId}-thought-${Date.now()}`
        this.hostApi?.emitSessionEvent(targetId, sessionId, {
          type: 'item.delta',
          turnId,
          itemId: state.activeThoughtItemId,
          itemType: 'reasoning',
          field: 'text',
          delta,
        })
        break
      }
      case 'tool_call':
      case 'tool_call_update': {
        // Flush message/thought item IDs so text after a tool call starts a clean block
        state.activeMsgItemId = null
        state.activeThoughtItemId = null
        const callId = String(update.toolCallId || `tool-${Date.now()}`)
        const diffs = extractAcpToolDiffs(update.content)
        const textOut = extractAcpContentText(update.content)
        const isBash = update.kind === 'execute' || /run_command|bash|shell/i.test(String(update.title || ''))

        if (diffs.length > 0) {
          this.hostApi?.emitSessionEvent(targetId, sessionId, {
            type: 'item.upsert',
            turnId,
            item: {
              id: callId,
              type: 'file_change',
              status: normalizeAcpStatus(update.status),
              changes: diffs,
            },
          })
        } else if (isBash) {
          const prev = state.toolCalls?.get(callId) || {}
          const cmd =
            update.rawInput?.CommandLine ||
            update.rawInput?.command ||
            update.title ||
            prev.command ||
            'command'
          const item = {
            id: callId,
            type: 'command_execution',
            command: String(cmd),
            cwd: update.rawInput?.Cwd || state.cwd || '',
            status: normalizeAcpStatus(update.status || prev.status || 'in_progress'),
            exitCode: typeof update.rawOutput?.exitCode === 'number' ? update.rawOutput.exitCode : prev.exitCode ?? null,
            output: textOut || (typeof update.rawOutput === 'string' ? update.rawOutput : prev.output || ''),
          }
          if (!state.toolCalls) state.toolCalls = new Map()
          state.toolCalls.set(callId, item)
          this.hostApi?.emitSessionEvent(targetId, sessionId, {
            type: 'item.upsert',
            turnId,
            item,
          })
        } else {
          const prev = state.toolCalls?.get(callId) || {}
          const item = {
            id: callId,
            type: 'tool_call',
            name: update.kind || prev.name || 'tool',
            title: update.title || prev.title || 'Tool Call',
            status: normalizeAcpStatus(update.status || prev.status || 'in_progress'),
            arguments: update.rawInput ?? prev.arguments ?? null,
            output: textOut || (update.rawOutput ? JSON.stringify(update.rawOutput, null, 2) : prev.output || ''),
            locations: Array.isArray(update.locations) ? update.locations : prev.locations || [],
          }
          if (!state.toolCalls) state.toolCalls = new Map()
          state.toolCalls.set(callId, item)
          this.hostApi?.emitSessionEvent(targetId, sessionId, {
            type: 'item.upsert',
            turnId,
            item,
          })
        }
        break
      }
      case 'plan': {
        const entries = Array.isArray(update.entries) ? update.entries : []
        this.hostApi?.emitSessionEvent(targetId, sessionId, {
          type: 'item.upsert',
          turnId,
          item: {
            id: `${turnId}-plan`,
            type: 'plan',
            entries: entries.map((e) => ({
              content: e.content || '',
              status: e.status || 'pending',
              priority: e.priority || 'medium',
            })),
          },
        })
        break
      }
      case 'usage_update':
        this.hostApi?.emitSessionEvent(targetId, sessionId, {
          type: 'session.usage',
          usage: {
            totalTokens: update.used ?? 0,
            contextWindow: update.size ?? null,
            cost: update.cost ?? null,
          },
        })
        break
      case 'config_option_update':
        if (Array.isArray(update.configOptions)) {
          state.config = {
            ...parseAcpConfigOptions(update.configOptions, null, null, this.cachedFallbackModels),
            syncContract: this.syncContract,
          }
          this.hostApi?.emitSessionEvent(targetId, sessionId, {
            type: 'session.config',
            config: state.config,
          })
        }
        break
      case 'available_commands_update':
        if (Array.isArray(update.availableCommands)) {
          state.commands = update.availableCommands
          this.hostApi?.emitSessionEvent(targetId, sessionId, {
            type: 'session.commands',
            commands: state.commands,
          })
        }
        break
      case 'session_info_update':
        if (update.title) {
          state.title = update.title
          this.hostApi?.emitSessionEvent(targetId, sessionId, {
            type: 'session.meta',
            title: update.title,
          })
        }
        break
      default:
        break
    }
  }

  _collectReplayUpdate(collector, update) {
    const kind = update.sessionUpdate
    if (kind === 'user_message_chunk') {
      const text = extractAcpContentText(update.content)
      if (!collector.currentTurn || collector.lastKind !== 'user') {
        collector.currentTurn = {
          id: `replay-turn-${collector.turns.length + 1}`,
          status: 'completed',
          items: [{ id: `replay-u-${collector.turns.length + 1}`, type: 'user_message', text }],
        }
        collector.turns.push(collector.currentTurn)
      } else {
        const uItem = collector.currentTurn.items[0]
        uItem.text += text
      }
      collector.lastKind = 'user'
      collector.lastMsg = null
      collector.lastThought = null
      return
    }
    if (!collector.currentTurn) {
      collector.currentTurn = {
        id: `replay-turn-${collector.turns.length + 1}`,
        status: 'completed',
        items: [],
      }
      collector.turns.push(collector.currentTurn)
    }
    if (kind === 'agent_message_chunk') {
      const text = extractAcpContentText(update.content)
      if (!collector.lastMsg || collector.lastKind !== 'assistant') {
        collector.lastMsg = {
          id: `replay-a-${collector.currentTurn.items.length + 1}`,
          type: 'assistant_message',
          text,
          streaming: false,
        }
        collector.currentTurn.items.push(collector.lastMsg)
      } else {
        collector.lastMsg.text += text
      }
      collector.lastKind = 'assistant'
    } else if (kind === 'agent_thought_chunk') {
      const text = extractAcpContentText(update.content)
      if (!collector.lastThought || collector.lastKind !== 'thought') {
        collector.lastThought = {
          id: `replay-t-${collector.currentTurn.items.length + 1}`,
          type: 'reasoning',
          summary: '',
          text,
          streaming: false,
        }
        collector.currentTurn.items.push(collector.lastThought)
      } else {
        collector.lastThought.text += text
      }
      collector.lastKind = 'thought'
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      collector.lastKind = 'tool'
      collector.lastMsg = null
      collector.lastThought = null
      const callId = String(update.toolCallId || `replay-tool-${collector.currentTurn.items.length + 1}`)
      const existing = collector.currentTurn.items.find((it) => it.id === callId)
      const diffs = extractAcpToolDiffs(update.content)
      const textOut = extractAcpContentText(update.content)
      const next = diffs.length
        ? { id: callId, type: 'file_change', status: normalizeAcpStatus(update.status), changes: diffs }
        : {
            id: callId,
            type: 'tool_call',
            name: update.kind || existing?.name || 'tool',
            title: update.title || existing?.title || 'Tool Call',
            status: normalizeAcpStatus(update.status || existing?.status || 'completed'),
            arguments: update.rawInput ?? existing?.arguments ?? null,
            output: textOut || existing?.output || '',
            locations: Array.isArray(update.locations) ? update.locations : existing?.locations || [],
          }
      if (existing) Object.assign(existing, next)
      else collector.currentTurn.items.push(next)
    }
  }

  _handleServerRequest(targetId, method, params = {}, rpcId) {
    if (method === 'session/request_permission') {
      const sessionId = params.sessionId || 'unknown'
      const requestId = `agy-${targetId}-${rpcId}-${Date.now()}`
      const toolCall = params.toolCall || {}
      const rawOptions = Array.isArray(params.options) ? params.options : []
      const options = rawOptions.map((opt) => ({
        id: opt.optionId,
        label: opt.name || opt.optionId,
        kind: opt.kind || '',
        tone: /allow/i.test(opt.kind || opt.optionId) ? 'primary' : 'danger',
      }))
      if (!options.length) {
        options.push(
          { id: 'allow_once', label: '允许本次', tone: 'primary' },
          { id: 'reject_once', label: '拒绝', tone: 'danger' },
        )
      }

      // In unified `full-access` mode, auto-select the ACP allow option for this session
      const sessionState = this.sessions.get(this._sKey(targetId, sessionId))
      const activeProfile = sessionState?.permissionProfile || this.defaultConfig?.permissionProfile || ''
      if (activeProfile === 'full-access') {
        const allowOpt =
          options.find((o) => /allow_always/i.test(o.kind || o.id)) ||
          options.find((o) => /allow/i.test(o.kind || o.id))
        if (allowOpt?.id) {
          return Promise.resolve({ outcome: { outcome: 'selected', optionId: allowOpt.id } })
        }
      }

      const diffs = extractAcpToolDiffs(toolCall.content)
      return new Promise((resolve, reject) => {
        this.pendingPermissions.set(requestId, {
          targetId,
          sessionId,
          resolve,
          reject,
        })
        this.hostApi?.registerPendingRequest({
          requestId,
          kind: 'approval',
          targetId,
          nativeSessionId: sessionId,
          title: `Antigravity 请求权限 · ${toolCall.title || toolCall.kind || '工具调用'}`,
          summary:
            toolCall.rawInput?.CommandLine ||
            toolCall.rawInput?.Path ||
            toolCall.title ||
            '请确认是否允许该工具调用',
          command: toolCall.rawInput?.CommandLine || '',
          diff: diffs.map((d) => d.diff).join('\n'),
          details: toolCall,
          options,
        })
      })
    }

    throw new Error(`Unsupported Antigravity ACP server request: ${method}`)
  }

  async respondApproval(requestId, decision) {
    const pending = this.pendingPermissions.get(requestId)
    if (!pending) throw new Error(`Antigravity 权限请求不存在: ${requestId}`)
    this.pendingPermissions.delete(requestId)
    const optionId = typeof decision === 'string' ? decision : decision?.optionId || ''
    const result =
      !optionId || optionId === 'cancel'
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId } }
    this.hostApi?.resolvePendingRequest(requestId, { optionId })
    pending.resolve(result)
  }

  async _runAgyCli(args, targetId = 'local', timeoutMs = 15_000) {
    const target = this.hostApi?.getTarget?.(targetId) || { id: 'local', kind: 'local' }
    if (target.kind === 'ssh') {
      const agyBin = target.agyBin || 'agy'
      const sshArgs = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8']
      if (target.port) sshArgs.push('-p', String(target.port))
      if (target.identityFile) sshArgs.push('-i', String(target.identityFile))
      const dest = target.user ? `${target.user}@${target.host}` : target.host
      const remoteCmd = `export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; ${[agyBin, ...args].map(shellQuote).join(' ')}`
      sshArgs.push(dest, remoteCmd)
      const { stdout } = await execFileAsync('ssh', sshArgs, { env: enrichedEnv(), timeout: timeoutMs })
      return stdout
    }
    if (!this.resolvedLocalBinary) {
      this.resolvedLocalBinary = await discoverAgyBinary(this.binaryOverride)
    }
    if (!this.resolvedLocalBinary) throw new Error('未找到 agy 可执行文件')
    const { stdout } = await execFileAsync(this.resolvedLocalBinary, args, { env: enrichedEnv(), timeout: timeoutMs })
    return stdout
  }

  async _fetchFallbackModels(targetId = 'local') {
    if (this.cachedFallbackModels.length) return this.cachedFallbackModels
    try {
      const stdout = await this._runAgyCli(['models'], targetId, 12_000)
      const seen = new Map()
      for (const line of stdout.split(/\r?\n/)) {
        const parts = line.trim().split(/\t+|\s{2,}/)
        if (parts.length >= 2 && /^[a-z0-9-]+$/i.test(parts[0])) {
          // Group base model slugs (e.g. gemini-4-neon-high -> gemini-4-neon) when ACP uses separate thought_level
          const rawSlug = parts[0]
          const baseSlug = rawSlug.replace(/-(low|medium|high|xhigh|max)$/, '')
          const baseName = parts[1].replace(/\s*\((Low|Medium|High|XHigh|Max)\)\s*$/, '').trim()
          if (!seen.has(baseSlug)) {
            seen.set(baseSlug, { id: baseSlug, name: baseName || baseSlug, description: '' })
          }
        }
      }
      this.cachedFallbackModels = [...seen.values()]
    } catch {
      // Keep empty
    }
    return this.cachedFallbackModels
  }

  async getRuntimeStatus(targetId = 'local') {
    if (this._canUseLocalDiskFastPath(targetId)) {
      const fast = await this._readLocalStatusFast()
      if (fast) return fast
    }
    try {
      const conn = await this._ensureConnection(targetId)
      const cachedQuota = this._quotaCache.get(targetId)?.data || null
      let quotaOk = Boolean(cachedQuota && cachedQuota.status === 'SUCCESS')
      let localAuthHint = false
      if (!quotaOk && !this.cachedTier && targetId === 'local') {
        const agyDir = join(homedir(), '.gemini', 'antigravity')
        localAuthHint =
          existsSync(join(agyDir, 'installation_id')) ||
          existsSync(join(agyDir, 'antigravity_state.pbtxt')) ||
          existsSync(join(agyDir, 'conversation_summaries.db'))
        // Refresh quota asynchronously in background so `getRuntimeStatus` never stalls ~9s on `agy usage --json`.
        if (!localAuthHint) {
          try {
            const q = await this.refreshQuota(targetId)
            quotaOk = Boolean(q && q.status === 'SUCCESS')
          } catch {
            quotaOk = false
          }
        }
      } else if (!quotaOk && !this.cachedTier) {
        try {
          const q = await this.refreshQuota(targetId)
          quotaOk = Boolean(q && q.status === 'SUCCESS')
        } catch {
          quotaOk = false
        }
      }
      const isAuthed = quotaOk || Boolean(this.cachedTier) || localAuthHint
      return {
        state: isAuthed ? 'ready' : 'auth_required',
        available: true,
        authenticated: isAuthed,
        version: conn.initResult?.agentInfo?.version || this.localVersion || 'acp',
        binary: conn.binaryUsed,
        account: {
          type: 'google',
          planType: this.cachedTier?.name || (quotaOk ? 'Google Account (已登录)' : localAuthHint ? 'Google Account' : ''),
          tierId: this.cachedTier?.id || '',
          authMethods: (conn.initResult?.authMethods || []).map((m) => m.name || m.id),
        },
        transport: conn.target?.kind || 'local',
        pid: conn.proc?.transportInfo?.pid || null,
      }
    } catch (err) {
      return {
        state: 'unavailable',
        available: false,
        authenticated: false,
        version: this.localVersion || '',
        binary: this.resolvedLocalBinary || '',
        error: err?.message || String(err),
      }
    }
  }

  async refreshQuota(targetId = 'local', { passive = false, force = false } = {}) {
    const cached = this._quotaCache.get(targetId)
    if (!force && cached && Date.now() - cached.at < 60_000) {
      return cached.data
    }
    if (passive && !this._hasReadyConnection(targetId)) {
      return cached?.data || null
    }
    const inFlight = this._quotaInFlight.get(targetId)
    if (inFlight) return inFlight
    const task = (async () => {
      const stdout = await this._runAgyCli(['usage', '--json'], targetId, 15_000)
      const parsed = parseAgyUsageJson(stdout)
      if (parsed) {
        this._quotaCache.set(targetId, { data: parsed, at: Date.now() })
      }
      return parsed
    })()
    this._quotaInFlight.set(targetId, task)
    try {
      return await task
    } finally {
      if (this._quotaInFlight.get(targetId) === task) {
        this._quotaInFlight.delete(targetId)
      }
    }
  }

  async getConfig(targetId = 'local', nativeSessionId = null) {
    if (nativeSessionId) {
      const s = this.sessions.get(this._sKey(targetId, nativeSessionId))
      if (s?.config) {
        return applyUnifiedPermissionToConfig(
          'antigravity',
          { ...s.config, syncContract: this.syncContract },
          { profileOverride: s.permissionProfile || '' },
        )
      }
    }
    // Check if any active session already gave us authoritative ACP configOptions
    for (const s of this.sessions.values()) {
      if (s.config) {
        return applyUnifiedPermissionToConfig(
          'antigravity',
          {
            ...s.config,
            current: {
              ...s.config.current,
              ...(this.defaultConfig.model ? { model: this.defaultConfig.model } : {}),
              ...(this.defaultConfig.effort ? { effort: this.defaultConfig.effort } : {}),
              ...(this.defaultConfig.mode ? { mode: this.defaultConfig.mode } : {}),
            },
            syncContract: this.syncContract,
          },
          { profileOverride: this.defaultConfig.permissionProfile || '' },
        )
      }
    }
    const fallbackModels = await this._fetchFallbackModels(targetId)
    const parsed = parseAcpConfigOptions([], null, null, fallbackModels)
    return applyUnifiedPermissionToConfig(
      'antigravity',
      {
        ...parsed,
        current: {
          ...parsed.current,
          ...(this.defaultConfig.model ? { model: this.defaultConfig.model } : {}),
          ...(this.defaultConfig.effort ? { effort: this.defaultConfig.effort } : {}),
          ...(this.defaultConfig.mode ? { mode: this.defaultConfig.mode } : {}),
        },
        syncContract: this.syncContract,
      },
      { profileOverride: this.defaultConfig.permissionProfile || '' },
    )
  }

  async updateConfig(patch = {}, targetId = 'local', nativeSessionId = null) {
    const permRes = resolveUnifiedPermissionPatch(
      patch,
      this.defaultConfig?.permissionProfile || this.defaultConfig?.mode || 'default',
    )
    const nativePerm = permRes.changed ? toNativePermission('antigravity', permRes.profile) : null

    if (!nativeSessionId) {
      this.defaultConfig = {
        ...this.defaultConfig,
        ...(patch.model ? { model: patch.model } : {}),
        ...(patch.effort ? { effort: patch.effort } : {}),
        ...(nativePerm
          ? { mode: nativePerm.mode, permissionProfile: nativePerm.profile }
          : patch.mode
            ? { mode: patch.mode }
            : {}),
      }
      return this.getConfig(targetId, null)
    }

    const conn = await this._ensureConnection(targetId)
    if (!conn.loadedSessions?.has(nativeSessionId)) {
      await this.loadSession(nativeSessionId, { targetId }).catch(() => {})
    }
    const sKey = this._sKey(targetId, nativeSessionId)
    const state = this.sessions.get(sKey) || {}
    let latestOptions = null

    const applyOpt = async (configId, value) => {
      if (!value) return
      const res = await conn.rpc.request('session/set_config_option', {
        sessionId: nativeSessionId,
        configId,
        value,
      })
      if (Array.isArray(res?.configOptions)) latestOptions = res.configOptions
    }

    if (patch.model) await applyOpt('model', patch.model)
    if (patch.effort) await applyOpt('thought_level', patch.effort)
    if (nativePerm?.mode) {
      state.permissionProfile = nativePerm.profile
      await applyOpt('mode', nativePerm.mode)
    } else if (patch.mode) {
      await applyOpt('mode', patch.mode)
    }

    if (latestOptions) {
      state.config = {
        ...parseAcpConfigOptions(latestOptions, null, null, this.cachedFallbackModels),
        syncContract: this.syncContract,
      }
    }
    this.sessions.set(sKey, state)
    return this.getConfig(targetId, nativeSessionId)
  }

  async listSessions({ targetId = 'local', workspacePaths = null } = {}) {
    if (this._canUseLocalSessionDbFastPath(targetId)) {
      const fast = await this._readLocalSessionsFast({ workspacePaths })
      if (fast) return fast
    }
    const conn = await this._ensureConnection(targetId)
    const rows = []
    const seen = new Set()
    let cursor
    for (let page = 0; page < 5; page++) {
      const res = await conn.rpc.request('session/list', cursor ? { cursor } : {})
      const batch = Array.isArray(res?.sessions) ? res.sessions : []
      for (const s of batch) {
        if (!s?.sessionId || seen.has(s.sessionId)) continue
        if (isAntigravitySubagentSession(s)) continue
        seen.add(s.sessionId)
        rows.push(s)
      }
      if (!res?.nextCursor || batch.length === 0) break
      cursor = res.nextCursor
    }
    return rows.map((s) => {
      const title = s.title || 'Antigravity 会话'
      const cwd = s.cwd || ''
      const updatedAt = s.updatedAt || s.createdAt || null
      this.sessionMetaCache.set(this._sKey(targetId, s.sessionId), { title, cwd, updatedAt })
      return {
        nativeSessionId: s.sessionId,
        targetId,
        title,
        preview: '',
        cwd,
        createdAt: s.createdAt || s.updatedAt || null,
        updatedAt,
        status: 'idle',
        source: 'antigravity-acp',
        archivedNative: false,
      }
    })
  }

  _localMcpServers(targetId = 'local') {
    const target = this.hostApi?.getTarget?.(targetId) || { id: targetId, kind: targetId === 'local' ? 'local' : 'ssh' }
    if (target.kind !== 'local') return []
    return buildAcpMcpServers(this.hostApi?.getMcpBridgeSpec?.() || null)
  }

  async createSession({ targetId = 'local', cwd, model, effort, mode, permissionProfile } = {}) {
    const conn = await this._ensureConnection(targetId)
    const isLocal = !conn.target || conn.target.kind === 'local'
    const effectiveCwd = cwd || (isLocal ? process.cwd() : conn.target?.remoteCwd || '.')
    const mcpServers = this._localMcpServers(targetId)
    const res = await conn.rpc.request('session/new', {
      cwd: effectiveCwd,
      mcpServers,
    })
    const sessionId = res?.sessionId
    if (!sessionId) throw new Error('Antigravity ACP 未返回 sessionId')
    conn.loadedSessions?.add(sessionId)

    if (res?._meta?.antigravity?.tier) {
      this.cachedTier = res._meta.antigravity.tier
    }

    let config = {
      ...parseAcpConfigOptions(res.configOptions, res.models, res.modes, this.cachedFallbackModels),
      syncContract: this.syncContract,
    }
    const desiredProfile = permissionProfile || this.defaultConfig.permissionProfile || ''
    const sKey = this._sKey(targetId, sessionId)
    this.sessions.set(sKey, {
      cwd: effectiveCwd,
      title: '新 Antigravity 会话',
      activeTurnId: null,
      replayCollector: null,
      commands: [],
      config,
      permissionProfile: desiredProfile || undefined,
      turns: [],
    })

    // Apply requested overrides if different from session defaults
    const desiredModel = model || this.defaultConfig.model
    const desiredEffort = effort || this.defaultConfig.effort
    const desiredMode = mode || (desiredProfile ? toNativePermission('antigravity', desiredProfile).mode : this.defaultConfig.mode)
    if (
      (desiredModel && desiredModel !== config.current.model) ||
      (desiredEffort && desiredEffort !== config.current.effort) ||
      (desiredMode && desiredMode !== config.current.mode) ||
      desiredProfile
    ) {
      config = await this.updateConfig(
        {
          ...(desiredModel && desiredModel !== config.current.model ? { model: desiredModel } : {}),
          ...(desiredEffort && desiredEffort !== config.current.effort ? { effort: desiredEffort } : {}),
          ...(desiredProfile ? { permissionProfile: desiredProfile } : {}),
          ...(desiredMode && desiredMode !== config.current.mode ? { mode: desiredMode } : {}),
        },
        targetId,
        sessionId,
      )
    }

    return {
      nativeSessionId: sessionId,
      title: '新 Antigravity 会话',
      cwd: effectiveCwd,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'idle',
      model: config.current.model,
      effort: config.current.effort,
      mode: config.current.mode,
      turns: [],
      config,
      commands: this.sessions.get(sKey)?.commands || [],
    }
  }

  async loadSession(nativeSessionId, { targetId = 'local', cwd = '' } = {}) {
    const conn = await this._ensureConnection(targetId)
    const sKey = this._sKey(targetId, nativeSessionId)
    let cachedMeta = this.sessionMetaCache.get(sKey)
    const existing = this.sessions.get(sKey)

    // Look up authoritative title & cwd from session/list if we don't have cached metadata yet
    if (!cachedMeta && (!existing?.cwd || !existing?.title || existing.title === 'Antigravity 会话')) {
      try {
        await this.listSessions({ targetId })
        cachedMeta = this.sessionMetaCache.get(sKey)
      } catch {
        // Ignore
      }
    }

    const isLocal = !conn.target || conn.target.kind === 'local'
    const effectiveCwd = cwd || existing?.cwd || cachedMeta?.cwd || (isLocal ? homedir() : conn.target?.remoteCwd || '.')
    const effectiveTitle =
      (existing?.title && existing.title !== 'Antigravity 会话' ? existing.title : '') ||
      cachedMeta?.title ||
      'Antigravity 会话'

    const prev = existing || {
      cwd: effectiveCwd,
      title: effectiveTitle,
      commands: [],
      config: null,
      turns: [],
    }
    prev.cwd = effectiveCwd
    prev.title = effectiveTitle

    const collector = { turns: [], currentTurn: null, lastKind: '', lastMsg: null, lastThought: null }
    prev.replayCollector = collector
    prev.cwd = effectiveCwd
    this.sessions.set(sKey, prev)

    let loadRes = null
    const mcpServers = this._localMcpServers(targetId)
    try {
      loadRes = await conn.rpc.request(
        'session/load',
        { sessionId: nativeSessionId, cwd: effectiveCwd, mcpServers },
        { timeoutMs: 25_000 },
      )
    } catch (err) {
      // Fallback to session/resume if session/load is unavailable or already active
      try {
        loadRes = await conn.rpc.request(
          'session/resume',
          { sessionId: nativeSessionId, cwd: effectiveCwd, mcpServers },
          { timeoutMs: 15_000 },
        )
      } catch {
        prev.replayCollector = null
        throw err
      }
    } finally {
      prev.replayCollector = null
    }

    if (loadRes?._meta?.antigravity?.tier) {
      this.cachedTier = loadRes._meta.antigravity.tier
    }
    conn.loadedSessions?.add(nativeSessionId)
    if (loadRes?.configOptions || loadRes?.models || loadRes?.modes) {
      prev.config = {
        ...parseAcpConfigOptions(loadRes.configOptions, loadRes.models, loadRes.modes, this.cachedFallbackModels),
        syncContract: this.syncContract,
      }
    }
    if (collector.turns.length) {
      prev.turns = collector.turns.map(normalizeTurn)
    }

    const config = prev.config || (await this.getConfig(targetId, nativeSessionId))
    return {
      nativeSessionId,
      title: prev.title || 'Antigravity 会话',
      cwd: effectiveCwd,
      updatedAt: new Date().toISOString(),
      status: prev.activeTurnId ? 'running' : 'idle',
      model: config.current.model,
      effort: config.current.effort,
      mode: config.current.mode,
      turns: prev.turns || [],
      config,
      commands: prev.commands || [],
    }
  }

  async forkSession(nativeSessionId, { targetId = 'local' } = {}) {
    const conn = await this._ensureConnection(targetId)
    const sKey = this._sKey(targetId, nativeSessionId)
    const prev = this.sessions.get(sKey)
    const cachedMeta = this.sessionMetaCache.get(sKey)
    const cwd = prev?.cwd || cachedMeta?.cwd || process.cwd()
    const res = await conn.rpc.request('session/fork', {
      sessionId: nativeSessionId,
      cwd,
      mcpServers: this._localMcpServers(targetId),
    })
    const newId = res?.sessionId
    if (!newId) throw new Error('Antigravity ACP 未返回 Fork 后的 sessionId')
    return this.loadSession(newId, { targetId, cwd })
  }

  async _buildAcpPrompt(input = {}) {
    const blocks = []
    const refs = Array.isArray(input.references) ? input.references : []
    let text = String(input.text || '')
    if (refs.length) {
      const refPrefix = refs.map((r) => `@${r.path || r}`).join(' ')
      text = text ? `${refPrefix}\n\n${text}` : refPrefix
    }
    if (text) blocks.push({ type: 'text', text })

    for (const att of Array.isArray(input.attachments) ? input.attachments : []) {
      const isImg = Boolean(att.isImage || att.kind === 'image')
      if (isImg && att.path) {
        try {
          const buf = await readFile(att.path)
          blocks.push({
            type: 'image',
            mimeType: att.mimeType || 'image/png',
            data: buf.toString('base64'),
          })
        } catch {
          blocks.push({ type: 'text', text: `[Attached image: ${att.path}]` })
        }
      } else if (att.path) {
        blocks.push({ type: 'text', text: `[Attached file: ${att.path}]` })
      }
    }
    if (!blocks.length) throw new Error('消息内容不能为空')
    return blocks
  }

  async sendPrompt(nativeSessionId, input, opts = {}) {
    const targetId = opts.targetId || 'local'
    const conn = await this._ensureConnection(targetId)
    const sKey = this._sKey(targetId, nativeSessionId)
    let state = this.sessions.get(sKey)
    if (!state || !conn.loadedSessions?.has(nativeSessionId)) {
      await this.loadSession(nativeSessionId, { targetId })
      state = this.sessions.get(sKey)
    }

    // Apply per-prompt config overrides if passed
    if (opts.model || opts.effort || opts.mode || opts.permissionProfile) {
      await this.updateConfig(
        {
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.effort ? { effort: opts.effort } : {}),
          ...(opts.permissionProfile ? { permissionProfile: opts.permissionProfile } : {}),
          ...(opts.mode ? { mode: opts.mode } : {}),
        },
        targetId,
        nativeSessionId,
      ).catch(() => {})
    }

    const turnId = `agy-turn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    state.activeTurnId = turnId
    state.activeMsgItemId = null
    state.activeThoughtItemId = null

    const promptBlocks = await this._buildAcpPrompt(input)
    const startedAt = Date.now()

    this.hostApi?.emitSessionEvent(targetId, nativeSessionId, {
      type: 'turn.started',
      turnId,
      initialItems: [
        {
          id: `${turnId}-user`,
          type: 'user_message',
          text: String(input.displayText ?? input.text ?? ''),
          attachments: input.attachments || [],
          createdAt: new Date().toISOString(),
        },
      ],
    })

    // ACP `session/prompt` resolves when the turn finishes; run asynchronously so HTTP returns immediately while SSE streams
    conn.rpc
      .request(
        'session/prompt',
        { sessionId: nativeSessionId, prompt: promptBlocks },
        { timeoutMs: 0 }, // Long-running agentic turns may take many minutes
      )
      .then((res) => {
        this._touchConnection(targetId)
        state.activeTurnId = null
        state.activeMsgItemId = null
        state.activeThoughtItemId = null
        const stopReason = res?.stopReason || 'end_turn'
        const status = stopReason === 'cancelled' ? 'interrupted' : 'completed'
        const u = res?.usage || null
        this.hostApi?.emitSessionEvent(targetId, nativeSessionId, {
          type: 'turn.completed',
          turnId,
          status,
          durationMs: Date.now() - startedAt,
          usage: u
            ? {
                inputTokens: u.inputTokens ?? 0,
                outputTokens: u.outputTokens ?? 0,
                cachedInputTokens: u.cachedReadTokens ?? 0,
                reasoningTokens: u.thoughtTokens ?? 0,
                totalTokens: u.totalTokens ?? 0,
              }
            : null,
        })
      })
      .catch((err) => {
        this._touchConnection(targetId)
        state.activeTurnId = null
        state.activeMsgItemId = null
        state.activeThoughtItemId = null
        this.hostApi?.emitSessionEvent(targetId, nativeSessionId, {
          type: 'turn.completed',
          turnId,
          status: 'failed',
          durationMs: Date.now() - startedAt,
          error: err?.message || String(err),
        })
      })

    return { turnId }
  }

  async interrupt(nativeSessionId, { targetId = 'local' } = {}) {
    const conn = await this._ensureConnection(targetId)
    conn.rpc.notify('session/cancel', { sessionId: nativeSessionId })
  }

  getDiagnostics() {
    const conns = {}
    for (const [tid, c] of this.connections.entries()) {
      conns[tid] = {
        ready: Boolean(c.ready),
        binary: c.binaryUsed || '',
        pid: c.proc?.transportInfo?.pid || null,
        agentInfo: c.initResult?.agentInfo || null,
        stderrTail: c.rpc?.stderrLines?.slice(-15) || [],
      }
    }
    return {
      resolvedLocalBinary: this.resolvedLocalBinary,
      localVersion: this.localVersion,
      tier: this.cachedTier,
      connections: conns,
      pendingPermissions: this.pendingPermissions.size,
    }
  }
}

export function apply(ctx, config = {}) {
  const provider = new AntigravityProvider(config)
  ctx.effect(() => ctx.agentHub.registerProvider(provider))
}
