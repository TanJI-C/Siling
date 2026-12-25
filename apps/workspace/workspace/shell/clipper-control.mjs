import { execFile } from 'node:child_process'
import { access, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isLinkedGitWorktree, resolveCodeRoot } from '../../siling-paths.mjs'
import { sanitizeHotKeyBindings } from '../shared/hotkey-bindings.mjs'

const execFileAsync = promisify(execFile)

export const DEFAULT_CLIPPER_CONFIG = Object.freeze({
  port: 3081,
  hotkeysEnabled: true,
  openMode: 'native',
  alwaysOnTop: true,
  showFloatingDock: true,
  followDshLifecycle: false,
  autoStartWorkspace: true,
  autoLaunchOnWorkspaceStart: true,
  launchAtLogin: false,
  launchAtLoginSilently: true,
  stopBackendOnQuit: true,
  hibernateOnWindowClose: false,
  mailNotificationsEnabled: true,
  doubleTapThresholdMs: 420,
  petEnabled: true,
  petId: 'yuezheng-ling',
  petSize: 'medium',
  petFollowCursor: true,
  petRoamEnabled: false,
  petEdgeSnapEnabled: true,
  petIdleActionsEnabled: true,
  petRestReminderEnabled: true,
  petRestReminderIntervalMinutes: 45,
  petRestReminderStyle: 'random',
  petRestReminderMode: 'bubble',
  petRestBreakDurationMinutes: 5,
  petRestAggressiveAction: 'auto',
  launcherEnabled: true,
  launcherAnchorMode: 'auto',
  clipboardHistoryEnabled: true,
  clipboardHistoryMaxItems: 200,
  clipboardHistoryRetentionDays: 30,
  clipboardAutoPaste: true,
  screenshotHotkeysEnabled: true,
  screenshotAutoDetectElements: true,
  hotkeyBindings: Object.freeze({}),
})

const ALLOWED_ACTIONS = new Set([
  'openWorkspace',
  'closeWorkspace',
  'hibernateWorkspace',
  'openNativeSettings',
  'restartServices',
  'stopServices',
  'openLog',
  'resetAccessibility',
  'revealApp',
  'openPanel',
  'closePanel',
  'openLauncher',
  'openClipboardHistory',
  'clearClipboardHistory',
  'startScreenshot',
  'pinClipboard',
  'closeAllPins',
  'openQuickChat',
  'openScreenRecordingSettings',
  'openAccessibilitySettings',
  'openAudioSettings',
  'testMailNotice',
  'petReaction',
  'refreshPets',
  'openPetsFolder',
])

const ALLOWED_PORTS = new Set([3081, 3082])

const ALLOWED_OPEN_MODES = new Set(['native', 'web', 'panel'])

const ALLOWED_PET_SIZES = new Set(['small', 'medium', 'large'])

const ALLOWED_PET_REST_STYLES = new Set(['gentle', 'tsundere', 'random'])

const ALLOWED_PET_REST_MODES = new Set(['bubble', 'aggressive'])

function normalizePetRestMode(raw) {
  if (typeof raw !== 'string') return ''
  const clean = raw.trim().toLowerCase()
  if (['aggressive', 'center', 'popup', 'strict'].includes(clean)) return 'aggressive'
  if (['bubble', 'subtle', 'gentle'].includes(clean)) return 'bubble'
  return ''
}

function normalizePetRestAggressiveAction(raw) {
  if (typeof raw !== 'string') return ''
  const clean = raw.trim().toLowerCase()
  if (!clean || clean === 'auto' || clean === 'style' || clean === 'default') return 'auto'
  return clean.slice(0, 64)
}

const ALLOWED_LAUNCHER_ANCHOR_MODES = new Set(['auto', 'center', 'dock'])

async function pathExists(p) {
  if (!p) return false
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

async function readJsonOrNull(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'))
  } catch {
    return null
  }
}

async function atomicWriteJson(filePath, obj) {
  await mkdir(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomUUID()}.tmp`
  await writeFile(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, filePath)
}

function detectPortFromArgv() {
  const idx = process.argv.indexOf('--port')
  if (idx >= 0 && process.argv[idx + 1] && /^\d+$/.test(process.argv[idx + 1])) {
    return Number(process.argv[idx + 1])
  }
  return 0
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function collectMatchingRelPaths(rootDir, relPrefix = '', matcher = () => false) {
  const fullDir = relPrefix ? join(rootDir, relPrefix) : rootDir
  let entries
  try {
    entries = await readdir(fullDir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      out.push(...(await collectMatchingRelPaths(rootDir, rel, matcher)))
    } else if (entry.isFile() && matcher(entry.name)) {
      out.push(rel)
    }
  }
  return out
}

async function discoverLocalPets(roots = []) {
  const seen = new Set()
  const out = []
  for (const { dir, source } of roots) {
    if (!dir) continue
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const petDir = join(dir, entry.name)
      const manifest = await readJsonOrNull(join(petDir, 'pet.json'))
      if (!manifest || typeof manifest !== 'object') continue
      const id = String(manifest.id || '').trim()
      if (!id || seen.has(id)) continue
      const sheetRel = String(manifest.spritesheetPath || 'spritesheet.webp').trim()
      const sheetAbs = resolve(petDir, sheetRel)
      if (!sheetAbs.startsWith(resolve(petDir) + '/')) continue
      if (!(await pathExists(sheetAbs))) continue

      let hasExtraSheet = false
      const extraRel = String(manifest.extraSpritesheetPath || '').trim()
      if (extraRel) {
        const extraAbs = resolve(petDir, extraRel)
        if (!extraAbs.startsWith(resolve(petDir) + '/')) continue
        hasExtraSheet = await pathExists(extraAbs)
      }
      const rawExtraActions = hasExtraSheet && Array.isArray(manifest.extraActions) ? manifest.extraActions : []
      const extraActions = rawExtraActions
        .filter((a) => a && typeof a === 'object' && String(a.id || '').trim())
        .map((a) => {
          const aid = String(a.id).trim()
          const dockEdge = ['left', 'right'].includes(String(a.dockEdge || '').trim().toLowerCase())
            ? String(a.dockEdge).trim().toLowerCase()
            : 'none'
          return {
            id: aid,
            label: String(a.label || aid).trim() || aid,
            statusText: String(a.statusText || '').trim(),
            row: Math.max(0, Number(a.row) || 0),
            frameCount: Array.isArray(a.frameDurations) && a.frameDurations.length > 0 ? a.frameDurations.length : 1,
            defaultCycles: Math.max(1, Number(a.defaultCycles) || 4),
            dockEdge,
            hideShadow: typeof a.hideShadow === 'boolean' ? a.hideShadow : dockEdge !== 'none',
            idleEligible: typeof a.idleEligible === 'boolean' ? a.idleEligible : dockEdge === 'none',
          }
        })
      const supportsEdgeDock = extraActions.some((a) => a.dockEdge === 'left' || a.dockEdge === 'right')

      seen.add(id)
      const version = Number(manifest.spriteVersionNumber) || 1
      out.push({
        id,
        displayName: String(manifest.displayName || id).trim() || id,
        description: String(manifest.description || '').trim(),
        spriteVersionNumber: version,
        supportsLookDirections: version >= 2,
        supportsEdgeDock,
        extraActions,
        source,
      })
    }
  }
  return out
}

export async function computeMacClipperSourceFingerprint(clipperDir) {
  if (!clipperDir) return ''
  const relFiles = []
  if (await pathExists(join(clipperDir, 'build_app.sh'))) {
    relFiles.push('build_app.sh')
  }
  relFiles.push(...(await collectMatchingRelPaths(clipperDir, 'Sources', (name) => name.endsWith('.swift'))))
  relFiles.push(
    ...(await collectMatchingRelPaths(
      clipperDir,
      'Resources',
      (name) => name.endsWith('.json') || name.endsWith('.webp') || name.endsWith('.png'),
    )),
  )
  if (relFiles.length === 0) return ''

  relFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const lines = []
  for (const rel of relFiles) {
    const content = await readFile(join(clipperDir, rel))
    const fileHash = createHash('sha256').update(content).digest('hex')
    lines.push(`${rel}\t${fileHash}\n`)
  }
  return createHash('sha256').update(lines.join(''), 'utf8').digest('hex')
}

export async function readBundleSourceFingerprint(appPath, execFileImpl = execFileAsync) {
  if (!appPath) return ''
  const plistPath = join(appPath, 'Contents/Info.plist')
  let buf
  try {
    buf = await readFile(plistPath)
  } catch {
    return ''
  }
  if (buf.subarray(0, 6).toString('ascii') === 'bplist') {
    try {
      const { stdout = '' } = await execFileImpl(
        '/usr/bin/plutil',
        ['-extract', 'SilingSourceFingerprint', 'raw', '-o', '-', plistPath],
        { timeout: 3000 },
      )
      return String(stdout).trim()
    } catch {
      return ''
    }
  }
  const xml = buf.toString('utf8')
  const match = xml.match(/<key>SilingSourceFingerprint<\/key>\s*<string>([^<]*)<\/string>/)
  return match ? match[1].trim() : ''
}

export function sanitizeClipperPatch(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const out = {}
  if (typeof src.port === 'number' && Number.isFinite(src.port)) {
    const p = Math.round(src.port)
    if (ALLOWED_PORTS.has(p)) out.port = p
  }
  if (typeof src.showFloatingDock === 'boolean') out.showFloatingDock = src.showFloatingDock
  if (typeof src.hotkeysEnabled === 'boolean') out.hotkeysEnabled = src.hotkeysEnabled
  if (ALLOWED_OPEN_MODES.has(src.openMode)) out.openMode = src.openMode
  if (typeof src.alwaysOnTop === 'boolean') out.alwaysOnTop = src.alwaysOnTop
  if (typeof src.followDshLifecycle === 'boolean') {
    out.followDshLifecycle = src.followDshLifecycle
    if (typeof src.autoStartWorkspace !== 'boolean') {
      out.autoStartWorkspace = !src.followDshLifecycle
    }
  }
  if (typeof src.autoStartWorkspace === 'boolean') {
    out.autoStartWorkspace = src.autoStartWorkspace
  }
  if (typeof src.autoLaunchOnWorkspaceStart === 'boolean') {
    out.autoLaunchOnWorkspaceStart = src.autoLaunchOnWorkspaceStart
  }
  if (typeof src.launchAtLogin === 'boolean') {
    out.launchAtLogin = src.launchAtLogin
  }
  if (typeof src.launchAtLoginSilently === 'boolean') {
    out.launchAtLoginSilently = src.launchAtLoginSilently
  }
  if (typeof src.stopBackendOnQuit === 'boolean') {
    out.stopBackendOnQuit = src.stopBackendOnQuit
  }
  if (typeof src.hibernateOnWindowClose === 'boolean') {
    out.hibernateOnWindowClose = src.hibernateOnWindowClose
  }
  if (typeof src.mailNotificationsEnabled === 'boolean') {
    out.mailNotificationsEnabled = src.mailNotificationsEnabled
  }
  if (typeof src.petEnabled === 'boolean') {
    out.petEnabled = src.petEnabled
  }
  if (typeof src.petId === 'string') {
    const cleanId = src.petId.trim()
    if (cleanId && cleanId.length <= 80) out.petId = cleanId
  }
  if (typeof src.petSize === 'string' && ALLOWED_PET_SIZES.has(src.petSize)) {
    out.petSize = src.petSize
  }
  if (typeof src.petFollowCursor === 'boolean') {
    out.petFollowCursor = src.petFollowCursor
  }
  if (typeof src.petRoamEnabled === 'boolean') {
    out.petRoamEnabled = src.petRoamEnabled
  }
  if (typeof src.petEdgeSnapEnabled === 'boolean') {
    out.petEdgeSnapEnabled = src.petEdgeSnapEnabled
  }
  if (typeof src.petIdleActionsEnabled === 'boolean') {
    out.petIdleActionsEnabled = src.petIdleActionsEnabled
  }
  if (typeof src.petRestReminderEnabled === 'boolean') {
    out.petRestReminderEnabled = src.petRestReminderEnabled
  }
  if (typeof src.petRestReminderIntervalMinutes === 'number' && Number.isFinite(src.petRestReminderIntervalMinutes)) {
    out.petRestReminderIntervalMinutes = Math.min(240, Math.max(1, Math.round(src.petRestReminderIntervalMinutes)))
  }
  if (typeof src.petRestReminderStyle === 'string') {
    const cleanStyle = src.petRestReminderStyle.trim().toLowerCase()
    if (ALLOWED_PET_REST_STYLES.has(cleanStyle)) out.petRestReminderStyle = cleanStyle
  }
  if (typeof src.petRestReminderMode === 'string') {
    const cleanMode = normalizePetRestMode(src.petRestReminderMode)
    if (ALLOWED_PET_REST_MODES.has(cleanMode)) out.petRestReminderMode = cleanMode
  }
  if (typeof src.petRestBreakDurationMinutes === 'number' && Number.isFinite(src.petRestBreakDurationMinutes)) {
    out.petRestBreakDurationMinutes = Math.min(60, Math.max(1, Math.round(src.petRestBreakDurationMinutes)))
  }
  if (typeof src.petRestAggressiveAction === 'string') {
    out.petRestAggressiveAction = normalizePetRestAggressiveAction(src.petRestAggressiveAction)
  }
  if (typeof src.launcherEnabled === 'boolean') {
    out.launcherEnabled = src.launcherEnabled
  }
  if (typeof src.launcherAnchorMode === 'string' && ALLOWED_LAUNCHER_ANCHOR_MODES.has(src.launcherAnchorMode)) {
    out.launcherAnchorMode = src.launcherAnchorMode
  }
  if (typeof src.clipboardHistoryEnabled === 'boolean') {
    out.clipboardHistoryEnabled = src.clipboardHistoryEnabled
  }
  if (typeof src.clipboardHistoryMaxItems === 'number' && Number.isFinite(src.clipboardHistoryMaxItems)) {
    out.clipboardHistoryMaxItems = Math.min(1000, Math.max(20, Math.round(src.clipboardHistoryMaxItems)))
  }
  if (typeof src.clipboardHistoryRetentionDays === 'number' && Number.isFinite(src.clipboardHistoryRetentionDays)) {
    out.clipboardHistoryRetentionDays = Math.min(365, Math.max(1, Math.round(src.clipboardHistoryRetentionDays)))
  }
  if (typeof src.clipboardAutoPaste === 'boolean') {
    out.clipboardAutoPaste = src.clipboardAutoPaste
  }
  if (typeof src.screenshotHotkeysEnabled === 'boolean') {
    out.screenshotHotkeysEnabled = src.screenshotHotkeysEnabled
  }
  if (typeof src.screenshotAutoDetectElements === 'boolean') {
    out.screenshotAutoDetectElements = src.screenshotAutoDetectElements
  }
  if (src.hotkeyBindings && typeof src.hotkeyBindings === 'object' && !Array.isArray(src.hotkeyBindings)) {
    out.hotkeyBindings = sanitizeHotKeyBindings(src.hotkeyBindings)
  }
  return out
}

export class DesktopAssistantController {
  constructor(libraryRoot, options = {}) {
    this.libraryRoot = resolve(libraryRoot)
    const defaultCheckout = resolveCodeRoot(import.meta.url)
    this.checkoutRoot = resolve(options.checkoutRoot || defaultCheckout)
    this.platform = options.platform || process.platform
    this.homeDir = resolve(options.homeDir || homedir())
    this.configFile = resolve(options.configFile || join(this.homeDir, '.siling.json'))
    this.bridgeFile = resolve(
      options.bridgeFile || join(this.libraryRoot, 'data/runtime/meetings/recorder-bridge.json'),
    )
    this.dshPort = Number(options.dshPort) || detectPortFromArgv() || (this.isLinkedWorktree ? 3082 : 3081)
    this.dshPid = Number(options.dshPid) || process.pid
    this.fetchImpl = options.fetchImpl || globalThis.fetch
    this.execFileImpl = options.execFileImpl || execFileAsync
    this.killImpl = options.killImpl || ((pid, sig) => process.kill(pid, sig))
    this.buildPromise = null
  }

  get isLinkedWorktree() {
    return isLinkedGitWorktree(this.checkoutRoot, this.libraryRoot)
  }

  normalizeWorkspaceCheckout(rawCheckout) {
    if (!rawCheckout || typeof rawCheckout !== 'string') return this.checkoutRoot
    const normalized = resolve(rawCheckout)
    // Self-heal legacy bug where defaultCheckout resolved to <libraryRoot>/code instead of <libraryRoot>.
    if (normalized === join(this.libraryRoot, 'code') || normalized === join(this.checkoutRoot, 'code')) {
      return this.checkoutRoot
    }
    return rawCheckout
  }

  async findClipperDir() {
    const candidates = [
      join(this.checkoutRoot, 'apps/desktop-macos'),
      join(this.checkoutRoot, 'code/mac-clipper'),
      join(this.libraryRoot, 'apps/desktop-macos'),
      join(this.libraryRoot, 'code/mac-clipper'),
    ]
    for (const candidate of candidates) {
      if (
        (await pathExists(join(candidate, 'Sources'))) ||
        (await pathExists(join(candidate, 'build_app.sh')))
      ) {
        return candidate
      }
    }
    return ''
  }

  async findAppBundle(expectedFingerprint = '') {
    const isRealHome = this.homeDir === resolve(homedir())
    const systemSiling = isRealHome ? ['/Applications/Siling.app'] : []
    const candidates = this.isLinkedWorktree
      ? [
          join(this.checkoutRoot, 'apps/desktop-macos/build/Siling.app'),
          join(this.checkoutRoot, 'code/mac-clipper/build/Siling.app'),
          ...systemSiling,
          join(this.homeDir, 'Applications/Siling.app'),
          join(this.libraryRoot, 'apps/desktop-macos/build/Siling.app'),
          join(this.libraryRoot, 'code/mac-clipper/build/Siling.app'),
        ]
      : [
          ...systemSiling,
          join(this.homeDir, 'Applications/Siling.app'),
          join(this.checkoutRoot, 'apps/desktop-macos/build/Siling.app'),
          join(this.checkoutRoot, 'code/mac-clipper/build/Siling.app'),
        ]
    const existing = []
    for (const candidate of candidates) {
      if (await pathExists(join(candidate, 'Contents/MacOS/Siling'))) {
        existing.push(candidate)
      }
    }
    if (existing.length === 0) return ''
    if (expectedFingerprint && existing.length > 1) {
      for (const candidate of existing) {
        const fp = await readBundleSourceFingerprint(candidate, this.execFileImpl)
        if (fp && fp === expectedFingerprint) return candidate
      }
    }
    return existing[0]
  }

  async findBuildScript() {
    const candidates = [
      join(this.checkoutRoot, 'apps/desktop-macos/build_app.sh'),
      join(this.checkoutRoot, 'code/mac-clipper/build_app.sh'),
      join(this.libraryRoot, 'apps/desktop-macos/build_app.sh'),
      join(this.libraryRoot, 'code/mac-clipper/build_app.sh'),
    ]
    for (const candidate of candidates) {
      if (await pathExists(candidate)) return candidate
    }
    return ''
  }

  async readSavedConfig() {
    const raw = await readJsonOrNull(this.configFile)
    const defaults = {
      ...DEFAULT_CLIPPER_CONFIG,
      workspaceCheckout: this.checkoutRoot,
      libraryRoot: this.libraryRoot,
      port: this.dshPort,
    }
    if (!raw || typeof raw !== 'object') return defaults
    return {
      ...defaults,
      ...raw,
      workspaceCheckout: this.normalizeWorkspaceCheckout(raw.workspaceCheckout),
      port: Number(raw.port) > 0 ? Number(raw.port) : defaults.port,
      openMode: ALLOWED_OPEN_MODES.has(raw.openMode) ? raw.openMode : 'native',
      showFloatingDock: typeof raw.showFloatingDock === 'boolean' ? raw.showFloatingDock : true,
      hotkeysEnabled: typeof raw.hotkeysEnabled === 'boolean' ? raw.hotkeysEnabled : true,
      alwaysOnTop: typeof raw.alwaysOnTop === 'boolean' ? raw.alwaysOnTop : true,
      followDshLifecycle: typeof raw.followDshLifecycle === 'boolean' ? raw.followDshLifecycle : false,
      autoStartWorkspace: typeof raw.autoStartWorkspace === 'boolean' ? raw.autoStartWorkspace : true,
      autoLaunchOnWorkspaceStart:
        typeof raw.autoLaunchOnWorkspaceStart === 'boolean' ? raw.autoLaunchOnWorkspaceStart : true,
      launchAtLogin: typeof raw.launchAtLogin === 'boolean' ? raw.launchAtLogin : false,
      launchAtLoginSilently:
        typeof raw.launchAtLoginSilently === 'boolean' ? raw.launchAtLoginSilently : true,
      stopBackendOnQuit: typeof raw.stopBackendOnQuit === 'boolean' ? raw.stopBackendOnQuit : true,
      hibernateOnWindowClose:
        typeof raw.hibernateOnWindowClose === 'boolean' ? raw.hibernateOnWindowClose : false,
      mailNotificationsEnabled:
        typeof raw.mailNotificationsEnabled === 'boolean' ? raw.mailNotificationsEnabled : true,
      doubleTapThresholdMs: Number(raw.doubleTapThresholdMs) > 0 ? Number(raw.doubleTapThresholdMs) : 420,
      petEnabled: typeof raw.petEnabled === 'boolean' ? raw.petEnabled : true,
      petId: typeof raw.petId === 'string' && raw.petId.trim() ? raw.petId.trim() : 'yuezheng-ling',
      petSize: ALLOWED_PET_SIZES.has(raw.petSize) ? raw.petSize : 'medium',
      petFollowCursor: typeof raw.petFollowCursor === 'boolean' ? raw.petFollowCursor : true,
      petRoamEnabled: typeof raw.petRoamEnabled === 'boolean' ? raw.petRoamEnabled : false,
      petEdgeSnapEnabled: typeof raw.petEdgeSnapEnabled === 'boolean' ? raw.petEdgeSnapEnabled : true,
      petIdleActionsEnabled: typeof raw.petIdleActionsEnabled === 'boolean' ? raw.petIdleActionsEnabled : true,
      petRestReminderEnabled: typeof raw.petRestReminderEnabled === 'boolean' ? raw.petRestReminderEnabled : true,
      petRestReminderIntervalMinutes:
        typeof raw.petRestReminderIntervalMinutes === 'number' && Number.isFinite(raw.petRestReminderIntervalMinutes)
          ? Math.min(240, Math.max(1, Math.round(raw.petRestReminderIntervalMinutes)))
          : 45,
      petRestReminderStyle:
        typeof raw.petRestReminderStyle === 'string' && ALLOWED_PET_REST_STYLES.has(raw.petRestReminderStyle.trim().toLowerCase())
          ? raw.petRestReminderStyle.trim().toLowerCase()
          : 'random',
      petRestReminderMode:
        ALLOWED_PET_REST_MODES.has(normalizePetRestMode(raw.petRestReminderMode))
          ? normalizePetRestMode(raw.petRestReminderMode)
          : 'bubble',
      petRestBreakDurationMinutes:
        typeof raw.petRestBreakDurationMinutes === 'number' && Number.isFinite(raw.petRestBreakDurationMinutes)
          ? Math.min(60, Math.max(1, Math.round(raw.petRestBreakDurationMinutes)))
          : 5,
      petRestAggressiveAction:
        typeof raw.petRestAggressiveAction === 'string'
          ? normalizePetRestAggressiveAction(raw.petRestAggressiveAction)
          : 'auto',
      hotkeyBindings: sanitizeHotKeyBindings(raw.hotkeyBindings),
    }
  }

  async writeSavedConfig(patch = {}) {
    const current = await this.readSavedConfig()
    const clean = sanitizeClipperPatch(patch)
    const next = {
      ...current,
      ...clean,
      workspaceCheckout: this.normalizeWorkspaceCheckout(current.workspaceCheckout),
      libraryRoot: current.libraryRoot || this.libraryRoot,
      port:
        typeof clean.port === 'number' && ALLOWED_PORTS.has(clean.port)
          ? clean.port
          : Number(current.port) > 0
            ? Number(current.port)
            : this.dshPort,
    }
    await atomicWriteJson(this.configFile, next)
    return next
  }

  isPidAlive(pid) {
    if (!pid || !Number.isFinite(Number(pid))) return false
    try {
      this.killImpl(Number(pid), 0)
      return true
    } catch (err) {
      return err?.code === 'EPERM'
    }
  }

  async readBridgeInfo() {
    const info = await readJsonOrNull(this.bridgeFile)
    if (!info || !info.port || !info.token) return null
    if (info.pid && !this.isPidAlive(info.pid)) return null
    return info
  }

  async bridgeRequest(info, path, method = 'GET', body = null, timeoutMs = 2500) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const res = await this.fetchImpl(`http://127.0.0.1:${info.port}${path}`, {
        method,
        headers: {
          'X-Recorder-Token': info.token,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: ctrl.signal,
      })
      const data = await res.json().catch(() => ({}))
      return { reachable: true, status: res.status, ok: res.ok, data }
    } catch (err) {
      return { reachable: false, status: 0, ok: false, error: err?.message || String(err) }
    } finally {
      clearTimeout(timer)
    }
  }

  async probeBridge() {
    const info = await this.readBridgeInfo()
    if (!info) return { running: false, supportsLiveControl: false, info: null, live: null, legacyStatus: null }
    const assistantRes = await this.bridgeRequest(info, '/assistant/status', 'GET', null, 1800)
    if (assistantRes.reachable && assistantRes.ok) {
      return {
        running: true,
        supportsLiveControl: true,
        info,
        live: assistantRes.data,
        legacyStatus: null,
      }
    }
    if (assistantRes.reachable && assistantRes.status === 404) {
      const legacyRes = await this.bridgeRequest(info, '/status', 'GET', null, 1500)
      if (legacyRes.reachable && legacyRes.ok) {
        return {
          running: true,
          supportsLiveControl: false,
          info,
          live: null,
          legacyStatus: legacyRes.data,
        }
      }
    }
    return { running: false, supportsLiveControl: false, info: null, live: null, legacyStatus: null }
  }

  async status() {
    const supported = this.platform === 'darwin'
    const clipperDir = supported ? await this.findClipperDir() : ''
    const sourceFingerprint = clipperDir ? await computeMacClipperSourceFingerprint(clipperDir) : ''
    const [appPath, buildScriptPath, saved, bridge] = await Promise.all([
      supported ? this.findAppBundle(sourceFingerprint) : Promise.resolve(''),
      supported ? this.findBuildScript() : Promise.resolve(''),
      this.readSavedConfig(),
      supported
        ? this.probeBridge()
        : Promise.resolve({ running: false, supportsLiveControl: false, info: null, live: null, legacyStatus: null }),
    ])

    const live = bridge.live
    const installedFingerprint = appPath ? await readBundleSourceFingerprint(appPath, this.execFileImpl) : ''
    const runningFingerprint = typeof live?.sourceFingerprint === 'string' ? live.sourceFingerprint.trim() : ''
    const installedOutdated = Boolean(sourceFingerprint && appPath && installedFingerprint !== sourceFingerprint)
    const runningOutdated = Boolean(
      bridge.running &&
        (!bridge.supportsLiveControl || (sourceFingerprint && runningFingerprint !== sourceFingerprint)),
    )
    const needsRebuild = Boolean(runningOutdated || (!bridge.running && installedOutdated))
    const outdatedReason =
      bridge.running && !bridge.supportsLiveControl
        ? 'legacy_bridge'
        : runningOutdated
          ? 'running_outdated'
          : installedOutdated
            ? 'installed_outdated'
            : ''
    const config = {
      showFloatingDock:
        bridge.supportsLiveControl && typeof live?.showFloatingDock === 'boolean'
          ? live.showFloatingDock
          : saved.showFloatingDock,
      hotkeysEnabled:
        bridge.supportsLiveControl && typeof live?.hotkeysEnabled === 'boolean'
          ? live.hotkeysEnabled
          : saved.hotkeysEnabled,
      openMode:
        bridge.supportsLiveControl && ALLOWED_OPEN_MODES.has(live?.openMode)
          ? live.openMode
          : saved.openMode,
      alwaysOnTop:
        bridge.supportsLiveControl && typeof live?.alwaysOnTop === 'boolean'
          ? live.alwaysOnTop
          : saved.alwaysOnTop,
      followDshLifecycle:
        bridge.supportsLiveControl && typeof live?.followDshLifecycle === 'boolean'
          ? live.followDshLifecycle
          : saved.followDshLifecycle,
      autoStartWorkspace:
        bridge.supportsLiveControl && typeof live?.autoStartWorkspace === 'boolean'
          ? live.autoStartWorkspace
          : saved.autoStartWorkspace,
      autoLaunchOnWorkspaceStart:
        bridge.supportsLiveControl && typeof live?.autoLaunchOnWorkspaceStart === 'boolean'
          ? live.autoLaunchOnWorkspaceStart
          : saved.autoLaunchOnWorkspaceStart,
      launchAtLogin:
        bridge.supportsLiveControl && typeof live?.launchAtLogin === 'boolean'
          ? live.launchAtLogin
          : saved.launchAtLogin,
      launchAtLoginSilently:
        bridge.supportsLiveControl && typeof live?.launchAtLoginSilently === 'boolean'
          ? live.launchAtLoginSilently
          : saved.launchAtLoginSilently,
      stopBackendOnQuit:
        bridge.supportsLiveControl && typeof live?.stopBackendOnQuit === 'boolean'
          ? live.stopBackendOnQuit
          : saved.stopBackendOnQuit,
      hibernateOnWindowClose:
        bridge.supportsLiveControl && typeof live?.hibernateOnWindowClose === 'boolean'
          ? live.hibernateOnWindowClose
          : saved.hibernateOnWindowClose,
      mailNotificationsEnabled:
        bridge.supportsLiveControl && typeof live?.mailNotificationsEnabled === 'boolean'
          ? live.mailNotificationsEnabled
          : saved.mailNotificationsEnabled,
      petEnabled:
        bridge.supportsLiveControl && typeof live?.petEnabled === 'boolean'
          ? live.petEnabled
          : saved.petEnabled,
      petId:
        bridge.supportsLiveControl && typeof live?.petId === 'string' && live.petId.trim()
          ? live.petId.trim()
          : saved.petId,
      petSize:
        bridge.supportsLiveControl && ALLOWED_PET_SIZES.has(live?.petSize)
          ? live.petSize
          : saved.petSize,
      petFollowCursor:
        bridge.supportsLiveControl && typeof live?.petFollowCursor === 'boolean'
          ? live.petFollowCursor
          : saved.petFollowCursor,
      petRoamEnabled:
        bridge.supportsLiveControl && typeof live?.petRoamEnabled === 'boolean'
          ? live.petRoamEnabled
          : saved.petRoamEnabled,
      petEdgeSnapEnabled:
        bridge.supportsLiveControl && typeof live?.petEdgeSnapEnabled === 'boolean'
          ? live.petEdgeSnapEnabled
          : saved.petEdgeSnapEnabled,
      petIdleActionsEnabled:
        bridge.supportsLiveControl && typeof live?.petIdleActionsEnabled === 'boolean'
          ? live.petIdleActionsEnabled
          : saved.petIdleActionsEnabled,
      petRestReminderEnabled:
        bridge.supportsLiveControl && typeof live?.petRestReminderEnabled === 'boolean'
          ? live.petRestReminderEnabled
          : saved.petRestReminderEnabled,
      petRestReminderIntervalMinutes:
        bridge.supportsLiveControl &&
        typeof live?.petRestReminderIntervalMinutes === 'number' &&
        Number.isFinite(live.petRestReminderIntervalMinutes)
          ? Math.min(240, Math.max(1, Math.round(live.petRestReminderIntervalMinutes)))
          : saved.petRestReminderIntervalMinutes,
      petRestReminderStyle:
        bridge.supportsLiveControl &&
        typeof live?.petRestReminderStyle === 'string' &&
        ALLOWED_PET_REST_STYLES.has(live.petRestReminderStyle.trim().toLowerCase())
          ? live.petRestReminderStyle.trim().toLowerCase()
          : saved.petRestReminderStyle,
      petRestReminderMode:
        bridge.supportsLiveControl && ALLOWED_PET_REST_MODES.has(normalizePetRestMode(live?.petRestReminderMode))
          ? normalizePetRestMode(live.petRestReminderMode)
          : saved.petRestReminderMode,
      petRestBreakDurationMinutes:
        bridge.supportsLiveControl &&
        typeof live?.petRestBreakDurationMinutes === 'number' &&
        Number.isFinite(live.petRestBreakDurationMinutes)
          ? Math.min(60, Math.max(1, Math.round(live.petRestBreakDurationMinutes)))
          : saved.petRestBreakDurationMinutes,
      petRestAggressiveAction:
        bridge.supportsLiveControl && typeof live?.petRestAggressiveAction === 'string'
          ? normalizePetRestAggressiveAction(live.petRestAggressiveAction)
          : saved.petRestAggressiveAction,
      launcherEnabled:
        bridge.supportsLiveControl && typeof live?.launcherEnabled === 'boolean'
          ? live.launcherEnabled
          : saved.launcherEnabled,
      launcherAnchorMode:
        bridge.supportsLiveControl && ALLOWED_LAUNCHER_ANCHOR_MODES.has(live?.launcherAnchorMode)
          ? live.launcherAnchorMode
          : saved.launcherAnchorMode,
      clipboardHistoryEnabled:
        bridge.supportsLiveControl && typeof live?.clipboardHistoryEnabled === 'boolean'
          ? live.clipboardHistoryEnabled
          : saved.clipboardHistoryEnabled,
      clipboardHistoryMaxItems:
        bridge.supportsLiveControl && typeof live?.clipboardHistoryMaxItems === 'number'
          ? live.clipboardHistoryMaxItems
          : saved.clipboardHistoryMaxItems,
      clipboardHistoryRetentionDays:
        bridge.supportsLiveControl && typeof live?.clipboardHistoryRetentionDays === 'number'
          ? live.clipboardHistoryRetentionDays
          : saved.clipboardHistoryRetentionDays,
      clipboardAutoPaste:
        bridge.supportsLiveControl && typeof live?.clipboardAutoPaste === 'boolean'
          ? live.clipboardAutoPaste
          : saved.clipboardAutoPaste,
      screenshotHotkeysEnabled:
        bridge.supportsLiveControl && typeof live?.screenshotHotkeysEnabled === 'boolean'
          ? live.screenshotHotkeysEnabled
          : saved.screenshotHotkeysEnabled,
      screenshotAutoDetectElements:
        bridge.supportsLiveControl && typeof live?.screenshotAutoDetectElements === 'boolean'
          ? live.screenshotAutoDetectElements
          : saved.screenshotAutoDetectElements,
      hotkeyBindings:
        bridge.supportsLiveControl && live?.hotkeyBindings && typeof live.hotkeyBindings === 'object'
          ? sanitizeHotKeyBindings(live.hotkeyBindings)
          : sanitizeHotKeyBindings(saved.hotkeyBindings),
    }

    const availablePets =
      Array.isArray(live?.availablePets) && live.availablePets.length > 0
        ? live.availablePets
        : await discoverLocalPets([
            { dir: join(this.homeDir, '.siling-pets'), source: 'userLibrary' },
            { dir: join(this.homeDir, '.codex/pets'), source: 'codex' },
            ...(appPath ? [{ dir: join(appPath, 'Contents/Resources/pets'), source: 'bundled' }] : []),
            ...(clipperDir ? [{ dir: join(clipperDir, 'Resources/pets'), source: 'bundled' }] : []),
          ])
    const activePet =
      live?.activePet && typeof live.activePet === 'object' && live.activePet.id
        ? live.activePet
        : availablePets.find((p) => p.id === config.petId) || availablePets[0] || null

    return {
      supported,
      platform: this.platform,
      appInstalled: Boolean(appPath),
      appPath,
      canBuild: Boolean(buildScriptPath),
      running: bridge.running,
      supportsLiveControl: bridge.supportsLiveControl,
      needsRebuild,
      installedOutdated,
      runningOutdated,
      outdatedReason,
      sourceFingerprint,
      installedFingerprint,
      runningFingerprint,
      pid: bridge.running ? Number(live?.pid || bridge.info?.pid || 0) || null : null,
      bundlePath: live?.bundlePath || appPath || '',
      port: Number(live?.port || saved.port || this.dshPort),
      dshPort: Number(live?.dshPort || this.dshPort),
      apiPort: Number(live?.apiPort || 8787),
      apiRunning: typeof live?.apiRunning === 'boolean' ? live.apiRunning : null,
      dshRunning: typeof live?.dshRunning === 'boolean' ? live.dshRunning : true,
      loginItemTarget: typeof live?.loginItemTarget === 'string' ? live.loginItemTarget : '',
      launcherLogPath:
        typeof live?.launcherLogPath === 'string' && live.launcherLogPath
          ? live.launcherLogPath
          : join(this.homeDir, 'Library/Logs/Siling/backend-launcher.log'),
      dockVisible: bridge.running
        ? bridge.supportsLiveControl
          ? Boolean(live?.dockVisible)
          : Boolean(saved.showFloatingDock)
        : false,
      panelVisible: Boolean(live?.panelVisible),
      launcherVisible: Boolean(live?.launcherVisible),
      clipboardHistoryCount: Number(live?.clipboardHistoryCount) || 0,
      indexedAppCount: Number(live?.indexedAppCount) || 0,
      petRestReminderRemainingSeconds:
        typeof live?.petRestReminderRemainingSeconds === 'number' && Number.isFinite(live.petRestReminderRemainingSeconds)
          ? Math.max(0, Math.round(live.petRestReminderRemainingSeconds))
          : null,
      petRestBreakActive: Boolean(live?.petRestBreakActive),
      petRestBreakRemainingSeconds:
        typeof live?.petRestBreakRemainingSeconds === 'number' && Number.isFinite(live.petRestBreakRemainingSeconds)
          ? Math.max(0, Math.round(live.petRestBreakRemainingSeconds))
          : null,
      workspaceWindowVisible: Boolean(live?.workspaceWindowVisible),
      accessibilityTrusted:
        typeof live?.accessibilityTrusted === 'boolean' ? live.accessibilityTrusted : null,
      hotkeyStatuses:
        live?.hotkeyStatuses && typeof live.hotkeyStatuses === 'object' ? live.hotkeyStatuses : {},
      hotkeyStatus: typeof live?.hotkeyStatus === 'string' ? live.hotkeyStatus : '',
      recordingState: live?.recordingState || bridge.legacyStatus?.state || 'idle',
      agentState: typeof live?.agentState === 'string' ? live.agentState : 'idle',
      agentLabel: typeof live?.agentLabel === 'string' ? live.agentLabel : '',
      availablePets,
      activePet,
      config,
      configPath: this.configFile,
      building: Boolean(this.buildPromise),
    }
  }

  async waitForBridgeState(expectedRunning, timeoutMs = 4500) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const probe = await this.probeBridge()
      if (probe.running === expectedRunning) return probe
      await sleep(180)
    }
    return this.probeBridge()
  }

  async start(options = {}) {
    if (this.platform !== 'darwin') {
      throw new Error('桌面悬浮助手仅支持 macOS')
    }
    const patch = {}
    if (typeof options.showFloatingDock === 'boolean') {
      patch.showFloatingDock = options.showFloatingDock
    }
    const saved = Object.keys(patch).length > 0 ? await this.writeSavedConfig(patch) : await this.readSavedConfig()

    const current = await this.probeBridge()
    if (current.running) {
      if (current.supportsLiveControl && Object.keys(patch).length > 0) {
        await this.bridgeRequest(current.info, '/assistant/config', 'POST', patch, 2500)
      }
      return this.status()
    }

    const clipperDir = await this.findClipperDir()
    const sourceFingerprint = clipperDir ? await computeMacClipperSourceFingerprint(clipperDir) : ''
    let appPath = await this.findAppBundle(sourceFingerprint)
    if (!appPath && options.buildIfMissing) {
      await this.build({ restart: false })
      appPath = await this.findAppBundle(sourceFingerprint)
    }
    if (!appPath) {
      throw new Error('尚未检测到已构建的 Siling.app，请先点击「一键构建并启动」')
    }

    const args = [
      '-n',
      '-g',
      '-a',
      appPath,
      '--args',
      '--port',
      String(this.dshPort),
      '--workspace',
      this.checkoutRoot,
      '--library',
      this.libraryRoot,
      saved.followDshLifecycle ? '--follow-dsh' : '--standalone',
      saved.showFloatingDock ? '--show-dock' : '--hide-dock',
    ]
    if (this.dshPid > 0 && saved.followDshLifecycle) {
      args.push('--dsh-pid', String(this.dshPid))
    }

    await this.execFileImpl('/usr/bin/open', args, { timeout: 10_000 })
    await this.waitForBridgeState(true, options.waitMs ?? 4500)
    return this.status()
  }

  async stop(options = {}) {
    if (this.platform !== 'darwin') {
      throw new Error('桌面悬浮助手仅支持 macOS')
    }
    const force = Boolean(options.force)
    const current = await this.probeBridge()
    if (!current.running) return this.status()

    const recState = current.live?.recordingState || current.legacyStatus?.state || 'idle'
    if (recState !== 'idle' && !force) {
      throw new Error('当前正在会议录音中，请先停止录音后再关闭悬浮助手')
    }

    if (current.supportsLiveControl) {
      const res = await this.bridgeRequest(current.info, '/assistant/action', 'POST', { action: 'quit', force }, 3000)
      if (res.reachable && !res.ok) {
        throw new Error(res.data?.error || '退出悬浮助手失败')
      }
    } else if (current.info?.pid) {
      try {
        this.killImpl(Number(current.info.pid), 'SIGTERM')
      } catch (err) {
        if (err?.code !== 'ESRCH') throw err
      }
    }

    await this.waitForBridgeState(false, options.waitMs ?? 2500)
    return this.status()
  }

  async updateConfig(rawPatch = {}) {
    const patch = sanitizeClipperPatch(rawPatch)
    if (Object.keys(patch).length === 0) {
      return this.status()
    }
    await this.writeSavedConfig(patch)

    if (this.platform !== 'darwin') {
      return this.status()
    }

    const current = await this.probeBridge()
    if (patch.showFloatingDock === true && !current.running) {
      const appPath = await this.findAppBundle()
      if (appPath) {
        return this.start({ showFloatingDock: true })
      }
      const st = await this.status()
      return {
        ...st,
        notice: '已开启悬浮栏偏好；尚未检测到 Siling.app，请点击「一键构建并启动」',
      }
    }

    if (current.running && current.supportsLiveControl) {
      const res = await this.bridgeRequest(current.info, '/assistant/config', 'POST', patch, 3000)
      if (!res.reachable || !res.ok) {
        throw new Error(res.data?.error || res.error || '同步配置到悬浮助手失败')
      }
      return this.status()
    }

    const st = await this.status()
    if (current.running && !current.supportsLiveControl) {
      return {
        ...st,
        notice: '配置已写入磁盘；当前运行的悬浮助手版本较旧，请点击「重新构建并重启」以支持网页即时控制',
      }
    }
    return st
  }

  async performAction(action, payload = {}) {
    if (this.platform !== 'darwin') {
      throw new Error('桌面悬浮助手仅支持 macOS')
    }
    if (!ALLOWED_ACTIONS.has(action)) {
      throw new Error(`不支持的悬浮助手动作: ${String(action)}`)
    }

    let current = await this.probeBridge()
    if (action === 'openAccessibilitySettings' && (!current.running || !current.supportsLiveControl)) {
      await this.execFileImpl(
        '/usr/bin/open',
        ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'],
        { timeout: 5000 },
      )
      return this.status()
    }
    if (action === 'openAudioSettings' && (!current.running || !current.supportsLiveControl)) {
      await this.execFileImpl(
        '/usr/bin/open',
        ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'],
        { timeout: 5000 },
      )
      return this.status()
    }
    if (action === 'openPetsFolder' && (!current.running || !current.supportsLiveControl)) {
      const petsDir = join(this.homeDir, '.siling-pets')
      await mkdir(petsDir, { recursive: true })
      await this.execFileImpl('/usr/bin/open', [petsDir], { timeout: 5000 })
      return this.status()
    }
    if (action === 'openLog' && (!current.running || !current.supportsLiveControl)) {
      const logFile = join(this.homeDir, 'Library/Logs/Siling/backend-launcher.log')
      const target = (await pathExists(logFile)) ? logFile : dirname(logFile)
      await mkdir(dirname(logFile), { recursive: true })
      await this.execFileImpl('/usr/bin/open', [target], { timeout: 5000 })
      return this.status()
    }
    if (action === 'revealApp' && (!current.running || !current.supportsLiveControl)) {
      const appPath = await this.findAppBundle()
      if (!appPath) throw new Error('尚未检测到已安装的 Siling.app')
      await this.execFileImpl('/usr/bin/open', ['-R', appPath], { timeout: 5000 })
      return this.status()
    }
    if (action === 'refreshPets' && (!current.running || !current.supportsLiveControl)) {
      return this.status()
    }

    if (
      (action === 'openPanel' ||
        action === 'openWorkspace' ||
        action === 'openNativeSettings' ||
        action === 'openLauncher' ||
        action === 'openClipboardHistory') &&
      !current.running
    ) {
      await this.start()
      current = await this.probeBridge()
    }

    if (!current.running) {
      throw new Error('桌面悬浮助手尚未运行，请先启动后再执行此操作')
    }
    if (!current.supportsLiveControl) {
      throw new Error('当前运行的悬浮助手版本较旧，请先点击「重新构建并重启」')
    }

    const res = await this.bridgeRequest(
      current.info,
      '/assistant/action',
      'POST',
      { action, ...(payload && typeof payload === 'object' ? payload : {}) },
      3500,
    )
    if (!res.reachable || !res.ok) {
      throw new Error(res.data?.error || res.error || '执行悬浮助手操作失败')
    }
    return this.status()
  }

  async build(options = {}) {
    if (this.platform !== 'darwin') {
      throw new Error('构建 Siling.app 仅支持 macOS')
    }
    const buildScript = await this.findBuildScript()
    if (!buildScript) {
      throw new Error('未找到 apps/desktop-macos/build_app.sh 构建脚本')
    }

    if (!this.buildPromise) {
      const buildArgs = this.isLinkedWorktree ? [buildScript, '--no-install'] : [buildScript]
      this.buildPromise = this.execFileImpl('/bin/bash', buildArgs, {
        cwd: dirname(buildScript),
        timeout: 180_000,
        maxBuffer: 4 * 1024 * 1024,
      }).finally(() => {
        this.buildPromise = null
      })
    }

    const { stdout = '', stderr = '' } = await this.buildPromise
    const restart = options.restart !== false
    if (restart) {
      const current = await this.probeBridge()
      if (current.running) {
        await this.stop({ force: false })
      }
      await this.start({ showFloatingDock: options.showFloatingDock })
    }
    const st = await this.status()
    const combined = [stdout, stderr].filter(Boolean).join('\n').trim()
    return {
      ...st,
      built: true,
      buildOutput: combined.split('\n').slice(-8).join('\n'),
    }
  }
}

export function registerClipperControl(ctx, papers, options = {}) {
  const controller = new DesktopAssistantController(papers.root, options)

  ctx.connection.fetch.register({
    path: '/api/siling.clipper',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const q = await request.json().catch(() => ({}))
        const op = String(q?.op || 'status')
        let result
        if (op === 'status') {
          result = await controller.status()
        } else if (op === 'start') {
          result = await controller.start({
            showFloatingDock: q.showFloatingDock,
            buildIfMissing: Boolean(q.buildIfMissing),
          })
        } else if (op === 'stop') {
          result = await controller.stop({ force: Boolean(q.force) })
        } else if (op === 'config') {
          result = await controller.updateConfig(q.config || q)
        } else if (op === 'action') {
          result = await controller.performAction(q.action, q.payload || q)
        } else if (op === 'build') {
          result = await controller.build({
            restart: q.restart !== false,
            showFloatingDock: q.showFloatingDock,
          })
        } else {
          throw new Error(`未知悬浮助手操作: ${op}`)
        }
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
      } catch (err) {
        return Response.json(
          { error: err?.message || String(err) },
          { status: 400, headers: { 'Cache-Control': 'no-store' } },
        )
      }
    },
  })

  return controller
}
