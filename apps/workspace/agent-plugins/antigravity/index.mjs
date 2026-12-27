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
import { constants as fsConstants, createReadStream, existsSync, watch as fsWatch } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { cleanSessionSnippet, isActiveItemStatus, normalizeQuotaBucket, normalizeTurn } from '../../agent-hub/contract.mjs'
import {
  hydrateAcpTurnsWithTranscriptQuotes,
  normalizeQuoteList,
  parseAntigravityUserInput,
} from '../../agent-hub/quotes.mjs'
import { buildSshControlArgs, enrichedEnv, JsonRpcClient, shellQuote, spawnStdioProcess } from '../../agent-hub/jsonrpc.mjs'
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

export function buildRemoteAgyProbeScript() {
  return [
    'echo "UNAME=$(uname -s 2>/dev/null || true)"',
    '([ -d "$HOME/.gemini/antigravity/conversations" ] || [ -d "$HOME/.gemini/antigravity/brain" ]) && echo "AGY_SHARED_EXISTS=1" || echo "AGY_SHARED_EXISTS=0"',
    '[ -s "$HOME/.gemini/antigravity/antigravity-oauth-token" ] && echo "AGY_SHARED_AUTH=1" || echo "AGY_SHARED_AUTH=0"',
    '[ -s "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" ] && echo "AGY_CLI_AUTH=1" || echo "AGY_CLI_AUTH=0"',
  ].join('; ')
}

export function parseRemoteAgyProbeOutput(stdout = '') {
  const map = {}
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const idx = line.indexOf('=')
    if (idx > 0) map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  const isDarwin = /^Darwin\b/i.test(map.UNAME || '')
  return {
    isDarwin,
    sharedDirExists: map.AGY_SHARED_EXISTS === '1',
    sharedAuth: isDarwin || map.AGY_SHARED_AUTH === '1',
    cliAuth: isDarwin || map.AGY_CLI_AUTH === '1',
  }
}

export function formatRemoteAgyLoginCommand({ agyBin = 'agy', appDataDir = 'antigravity' } = {}) {
  const bin = String(agyBin || 'agy').trim() || 'agy'
  const dir = String(appDataDir || '').trim()
  if (dir && dir !== 'antigravity-cli') {
    return `${bin} acp --app-data-dir ${dir} --login`
  }
  return `${bin} login`
}

/**
 * Choose which `--app-data-dir` to pass to remote SSH `agy acp --stdio`.
 *
 * - Explicit `configured` (`antigravity`, `antigravity-cli`, or custom dir) is always respected.
 * - In Auto mode (`''` or `'auto'`):
 *   - Uses `antigravity` whenever `~/.gemini/antigravity` exists and has valid auth (macOS keychain
 *     or Linux file-based OAuth token `~/.gemini/antigravity/antigravity-oauth-token`), keeping IDE/Hub
 *     and UAW sessions unified.
 *   - If `~/.gemini/antigravity` exists on Linux SSH without its own OAuth token while
 *     `antigravity-cli` IS authenticated, safely falls back to `antigravity-cli` (`appDataDir: ''`)
 *     so remote chatting keeps working, while flagging `fallbackFromShared` + `sharedNeedsAuth` so
 *     the UI surfaces the exact login command and auto-promotes once signed in.
 */
export function chooseRemoteAgyAppDataDir({
  configured = '',
  sharedDirExists = false,
  sharedAuth = false,
  cliAuth = false,
  isDarwin = false,
} = {}) {
  const raw = String(configured || '').trim()
  const cleanConfigured = raw.toLowerCase() === 'auto' ? '' : raw
  if (cleanConfigured) {
    return {
      appDataDir: cleanConfigured === 'antigravity-cli' ? '' : cleanConfigured,
      effectiveDirName: cleanConfigured,
      explicit: true,
      sharedNeedsAuth: cleanConfigured === 'antigravity' && !isDarwin && !sharedAuth,
      fallbackFromShared: false,
    }
  }
  if (sharedDirExists) {
    if (isDarwin || sharedAuth) {
      return {
        appDataDir: 'antigravity',
        effectiveDirName: 'antigravity',
        explicit: false,
        sharedNeedsAuth: false,
        fallbackFromShared: false,
      }
    }
    if (cliAuth) {
      return {
        appDataDir: '',
        effectiveDirName: 'antigravity-cli',
        explicit: false,
        sharedNeedsAuth: true,
        fallbackFromShared: true,
      }
    }
    return {
      appDataDir: 'antigravity',
      effectiveDirName: 'antigravity',
      explicit: false,
      sharedNeedsAuth: true,
      fallbackFromShared: false,
    }
  }
  return {
    appDataDir: '',
    effectiveDirName: 'antigravity-cli',
    explicit: false,
    sharedNeedsAuth: false,
    fallbackFromShared: false,
  }
}

function isAcpAuthError(err) {
  if (!err) return false
  const msg = String(err?.message || err || '')
  if (Number(err?.code) === -32000 && /auth/i.test(msg)) return true
  return /authentication required|auth_required|not logged into antigravity/i.test(msg)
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

export function extractAcpContentAttachments(content) {
  const out = []
  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (node.type === 'content' && node.content) {
      visit(node.content)
      return
    }
    if (node.type === 'image') {
      const mimeType = String(node.mimeType || node.mediaType || 'image/png').trim() || 'image/png'
      const rawData = typeof node.data === 'string' ? node.data.trim() : ''
      const dataUrl = rawData
        ? rawData.startsWith('data:')
          ? rawData
          : `data:${mimeType};base64,${rawData}`
        : ''
      const rawUri = typeof node.uri === 'string' ? node.uri.trim() : ''
      let localPath = ''
      let url = ''
      if (/^file:\/\//i.test(rawUri)) {
        try {
          localPath = decodeURIComponent(rawUri.replace(/^file:\/\//i, ''))
        } catch {
          localPath = rawUri.replace(/^file:\/\//i, '')
        }
      } else if (/^(?:https?:\/\/|data:image\/|\/?api\/uaw\.asset\?)/i.test(rawUri)) {
        url = rawUri
      }
      if (dataUrl || url || localPath) {
        const fallbackName = localPath ? localPath.split(/[\\/]/).pop() || 'image' : 'image'
        out.push({
          kind: 'image',
          isImage: true,
          name: String(node.name || fallbackName),
          mimeType,
          ...(dataUrl ? { dataUrl } : {}),
          ...(url ? { url } : {}),
          ...(localPath ? { path: localPath } : {}),
        })
      }
      return
    }
    if (node.type === 'resource_link') {
      const rawUri = String(node.uri || '').trim()
      const mimeType = String(node.mimeType || '').trim()
      let localPath = ''
      let url = ''
      if (/^file:\/\//i.test(rawUri)) {
        try {
          localPath = decodeURIComponent(rawUri.replace(/^file:\/\//i, ''))
        } catch {
          localPath = rawUri.replace(/^file:\/\//i, '')
        }
      } else if (/^(?:https?:\/\/|data:image\/)/i.test(rawUri)) {
        url = rawUri
      }
      const isImage =
        /^image\//i.test(mimeType) || /\.(?:png|jpe?g|gif|webp|bmp|avif)(?:$|[?#])/i.test(rawUri)
      if (localPath || url) {
        const fallbackName = localPath ? localPath.split(/[\\/]/).pop() || 'attachment' : 'attachment'
        out.push({
          kind: isImage ? 'image' : 'file',
          isImage,
          name: String(node.name || fallbackName),
          ...(mimeType ? { mimeType } : {}),
          ...(localPath ? { path: localPath } : {}),
          ...(url ? { url } : {}),
        })
      }
      return
    }
    if (node.type === 'resource' && node.resource && typeof node.resource === 'object') {
      const res = node.resource
      const mimeType = String(res.mimeType || '').trim()
      const rawUri = String(res.uri || '').trim()
      let localPath = ''
      if (/^file:\/\//i.test(rawUri)) {
        try {
          localPath = decodeURIComponent(rawUri.replace(/^file:\/\//i, ''))
        } catch {
          localPath = rawUri.replace(/^file:\/\//i, '')
        }
      }
      if (typeof res.blob === 'string' && res.blob.trim() && /^image\//i.test(mimeType)) {
        const blob = res.blob.trim()
        const dataUrl = blob.startsWith('data:') ? blob : `data:${mimeType};base64,${blob}`
        const fallbackName = localPath ? localPath.split(/[\\/]/).pop() || 'image' : 'image'
        out.push({
          kind: 'image',
          isImage: true,
          name: String(res.name || fallbackName),
          mimeType,
          dataUrl,
          ...(localPath ? { path: localPath } : {}),
        })
      } else if (localPath) {
        const isImage =
          /^image\//i.test(mimeType) || /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(localPath)
        out.push({
          kind: isImage ? 'image' : 'file',
          isImage,
          name: String(res.name || localPath.split(/[\\/]/).pop() || 'attachment'),
          ...(mimeType ? { mimeType } : {}),
          path: localPath,
        })
      }
    }
  }
  visit(content)
  return out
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

/**
 * Extract structured questions from an Antigravity ACP `ask_question` tool_call
 * notification or normalized timeline item.
 */
export function extractAskQuestionPayload(source) {
  if (!source || typeof source !== 'object') return null
  const name = String(source.name || source.toolName || '').trim().toLowerCase()
  const title = String(source.title || '').trim()
  const isAsk = name === 'ask_question' || /(?:^|\b)ask_question(?:\b|$)/i.test(title)
  if (!isAsk) return null

  const rawInput =
    source.rawInput && typeof source.rawInput === 'object'
      ? source.rawInput
      : source.args && typeof source.args === 'object'
        ? source.args
        : source.arguments && typeof source.arguments === 'object'
          ? source.arguments
          : null
  const rawQuestions = Array.isArray(rawInput?.questions) ? rawInput.questions : []
  if (!rawQuestions.length) return null

  const questions = rawQuestions
    .map((q, idx) => {
      if (!q || typeof q !== 'object') return null
      const questionText = String(q.question || q.prompt || '').trim()
      if (!questionText) return null
      const rawOpts = Array.isArray(q.options) ? q.options : []
      const options = rawOpts
        .map((opt, optIdx) => {
          if (opt && typeof opt === 'object') {
            const rawLabel = String(opt.label ?? opt.text ?? opt.value ?? '').trim()
            if (!rawLabel) return null
            const recommended = Boolean(opt.recommended) || /^\(Recommended\)\s*/i.test(rawLabel)
            const label = rawLabel.replace(/^\(Recommended\)\s*/i, '').trim() || rawLabel
            return {
              id: String(opt.id ?? optIdx + 1),
              index: optIdx + 1,
              label,
              rawLabel,
              description: String(opt.description || ''),
              recommended,
            }
          }
          const rawLabel = String(opt ?? '').trim()
          if (!rawLabel) return null
          const recommended = /^\(Recommended\)\s*/i.test(rawLabel)
          const label = rawLabel.replace(/^\(Recommended\)\s*/i, '').trim() || rawLabel
          return {
            id: String(optIdx + 1),
            index: optIdx + 1,
            label,
            rawLabel,
            description: '',
            recommended,
          }
        })
        .filter(Boolean)

      return {
        id: String(q.id || `q${idx + 1}`),
        header: String(q.header || (rawQuestions.length > 1 ? `问题 ${idx + 1}` : '')),
        question: questionText,
        multiSelect: Boolean(q.is_multi_select ?? q.isMultiSelect ?? q.multiSelect ?? false),
        isOther: true,
        isSecret: Boolean(q.isSecret ?? q.is_secret ?? false),
        options,
      }
    })
    .filter(Boolean)

  if (!questions.length) return null
  return {
    toolCallId: String(source.toolCallId || source.id || `ask-${Date.now()}`),
    questions,
  }
}

/**
 * Inspect replayed turns from `session/load` to detect whether the session
 * currently ends with an unanswered `ask_question` tool call.
 */
export function findUnansweredAskQuestion(turns = []) {
  if (!Array.isArray(turns) || turns.length === 0) return null
  const lastTurn = turns[turns.length - 1]
  const items = Array.isArray(lastTurn?.items) ? lastTurn.items : []
  if (!items.length) return null

  let askIdx = -1
  let askPayload = null
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it?.type === 'tool_call') {
      const extracted = extractAskQuestionPayload(it)
      if (extracted) {
        askIdx = i
        askPayload = extracted
        break
      }
    }
  }
  if (askIdx < 0 || !askPayload) return null
  if (items[askIdx]?.status === 'interrupted') return null

  const firstQuestion = askPayload.questions[0]?.question || ''
  for (let i = askIdx + 1; i < items.length; i++) {
    const after = items[i]
    if (!after) continue
    if (
      after.type === 'user_message' ||
      after.type === 'tool_call' ||
      after.type === 'command_execution' ||
      after.type === 'file_change' ||
      after.type === 'plan'
    ) {
      return null
    }
    if (after.type === 'assistant_message') {
      const txt = String(after.text || '').trim()
      const looksLikeFallback =
        !txt ||
        /(?:^|\n)\s*[-*]\s*\[1\]\s+/.test(txt) ||
        (firstQuestion && txt.includes(firstQuestion.slice(0, 24)))
      if (!looksLikeFallback) return null
    }
  }
  return askPayload
}

/**
 * Compute a stable content fingerprint for an `ask_question` payload so that
 * live ACP calls (`call_...`) and local/remote `transcript.jsonl` replays
 * (`transcript-tool-N-0`) recognize they refer to the same unanswered question
 * instead of replacing and invalidating an active prompt card.
 */
export function askQuestionSignature(questions = []) {
  const qs = Array.isArray(questions) ? questions : []
  if (!qs.length) return ''
  return JSON.stringify(
    qs.map((q) => ({
      q: String(q?.question || '').trim(),
      m: Boolean(q?.multiSelect),
      o: (Array.isArray(q?.options) ? q.options : []).map((opt) =>
        String(typeof opt === 'object' ? opt?.label ?? opt?.rawLabel ?? '' : opt ?? '').trim(),
      ),
    })),
  )
}

/**
 * Format structured user answers to an Antigravity `ask_question` into a clean
 * next-turn prompt string for `agy acp`.
 */
export function formatAntigravityQuestionReply(questions = [], answers = {}) {
  const qs = Array.isArray(questions) ? questions : []
  const entries = []
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i]
    const raw = answers?.[q.id]
    let parts = []
    if (Array.isArray(raw)) {
      parts = raw.map((v) => String(v ?? '').trim()).filter(Boolean)
    } else if (raw && typeof raw === 'object') {
      const fromSelected = Array.isArray(raw.selected) ? raw.selected : Array.isArray(raw.answers) ? raw.answers : []
      parts = fromSelected.map((v) => String(v ?? '').trim()).filter(Boolean)
      const custom = String(raw.custom ?? raw.other ?? '').trim()
      if (custom && !parts.includes(custom)) parts.push(custom)
    } else if (raw != null && String(raw).trim()) {
      parts = [String(raw).trim()]
    }
    if (!parts.length) continue

    const opts = Array.isArray(q.options) ? q.options : []
    const formattedParts = parts.map((val) => {
      const matched = opts.find((o) => o.label === val || o.rawLabel === val)
      if (matched && matched.index) {
        return `[${matched.index}] ${matched.label}`
      }
      return val
    })
    entries.push({
      index: i + 1,
      question: q.question || `问题 ${i + 1}`,
      answer: formattedParts.join('；'),
    })
  }
  if (!entries.length) return ''
  if (qs.length <= 1 && entries.length === 1) {
    return `${entries[0].question}\n回答：${entries[0].answer}`
  }
  return entries.map((e) => `${e.index}. ${e.question}\n回答：${e.answer}`).join('\n\n')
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

function unwrapTranscriptArgValue(val) {
  if (typeof val !== 'string') return val
  const trimmed = val.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return val
    }
  }
  return val
}

function unwrapTranscriptArgs(args) {
  if (!args || typeof args !== 'object') return args ?? null
  if (Array.isArray(args)) return args.map(unwrapTranscriptArgValue)
  const out = {}
  for (const [k, v] of Object.entries(args)) {
    out[k] = unwrapTranscriptArgValue(v)
  }
  return out
}

const TRANSCRIPT_HYDRATE_TYPES = new Set([
  'USER_INPUT',
  'PLANNER_RESPONSE',
  'MODEL_RESPONSE',
  'ASSISTANT_MESSAGE',
  'GENERIC',
  'TOOL_RESULT',
  'COMMAND_OUTPUT',
])

function lookupFullTranscriptLine(fullLines, index) {
  if (!fullLines) return undefined
  if (fullLines instanceof Map) return fullLines.get(index)
  if (Array.isArray(fullLines)) return fullLines[index]
  return undefined
}

const MAX_HYDRATED_TRANSCRIPT_LINE_CHARS = 4 * 1024 * 1024
const MAX_HYDRATED_TRANSCRIPT_TOTAL_CHARS = 16 * 1024 * 1024

async function readSelectedTranscriptLines(filePath, indices = []) {
  const wanted = new Set(
    (Array.isArray(indices) ? indices : []).filter((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0),
  )
  const result = new Map()
  if (wanted.size === 0) return result
  let maxIndex = -1
  for (const idx of wanted) {
    if (idx > maxIndex) maxIndex = idx
  }
  const stream = createReadStream(filePath, { encoding: 'utf8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  let lineIndex = 0
  let totalChars = 0
  try {
    for await (const line of rl) {
      if (wanted.has(lineIndex)) {
        if (line.length <= MAX_HYDRATED_TRANSCRIPT_LINE_CHARS && totalChars + line.length <= MAX_HYDRATED_TRANSCRIPT_TOTAL_CHARS) {
          result.set(lineIndex, line)
          totalChars += line.length
        }
        if (result.size >= wanted.size || totalChars >= MAX_HYDRATED_TRANSCRIPT_TOTAL_CHARS) break
      }
      lineIndex += 1
      if (lineIndex > maxIndex) break
    }
  } finally {
    rl.close()
    stream.destroy()
  }
  return result
}

/**
 * Build remote SSH script that reads Antigravity `transcript.jsonl` and hydrates
 * any entries marked with `truncated_fields` from sibling `transcript_full.jsonl`
 * on the remote host in a single round-trip (skipping bulky system/checkpoint lines).
 */
export function buildRemoteAntigravityTranscriptScript(dirs = ['antigravity', 'antigravity-cli'], nativeSessionId = '') {
  const cleanDirs = (Array.isArray(dirs) && dirs.length ? dirs : ['antigravity', 'antigravity-cli'])
    .map((d) => String(d || '').replace(/[^A-Za-z0-9._-]/g, ''))
    .filter(Boolean)
  const cleanSessionId = String(nativeSessionId || '').replace(/[^A-Za-z0-9._-]/g, '')
  if (!cleanSessionId) return 'exit 1'
  const pyCode = [
    'import itertools, json, sys',
    'want = {"USER_INPUT","PLANNER_RESPONSE","MODEL_RESPONSE","ASSISTANT_MESSAGE","GENERIC","TOOL_RESULT","COMMAND_OUTPUT"}',
    'with open(sys.argv[1], encoding="utf-8", errors="replace") as fc, open(sys.argv[2], encoding="utf-8", errors="replace") as ff:',
    ' for lc, lf in itertools.zip_longest(fc, ff):',
    '  if lc is None: break',
    '  out = lc',
    '  if lf and "truncated_fields" in lc:',
    '   try:',
    '    o = json.loads(lc)',
    '    t = str(o.get("type", "")).upper()',
    '    s = str(o.get("source", "")).upper()',
    '    if t in want and not (t == "USER_INPUT" and s in ("SYSTEM", "INTERNAL")) and o.get("truncated_fields"):',
    '     fo = json.loads(lf)',
    '     si, fsi = o.get("step_index"), fo.get("step_index")',
    '     if not (isinstance(si, int) and isinstance(fsi, int) and si != fsi):',
    '      out = lf',
    '   except Exception:',
    '    pass',
    '  sys.stdout.write(out if out.endswith("\\n") else out + "\\n")',
  ].join('\n')
  return [
    `for d in ${cleanDirs.join(' ')}; do`,
    `  dir="$HOME/.gemini/$d/brain/${cleanSessionId}/.system_generated/logs"`,
    '  f="$dir/transcript.jsonl"',
    '  ff="$dir/transcript_full.jsonl"',
    '  if [ -s "$f" ]; then',
    '    if [ -s "$ff" ] && command -v python3 >/dev/null 2>&1; then',
    `      python3 -c ${shellQuote(pyCode)} "$f" "$ff" | gzip -1`,
    '    elif [ -s "$ff" ]; then',
    '      gzip -1 -c "$ff"',
    '    else',
    '      gzip -1 -c "$f"',
    '    fi',
    '    exit 0',
    '  elif [ -s "$ff" ]; then',
    '    gzip -1 -c "$ff"',
    '    exit 0',
    '  fi',
    'done',
    'exit 1',
  ].join('\n')
}

/**
 * Fast local parser for `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`.
 * Avoids cold-starting `agy acp` and replaying thousands of JSON-RPC chunks just to view a session.
 *
 * Also supports optional `fullLines` (Array or Map from sibling `transcript_full.jsonl`) to recover
 * any truncated `USER_INPUT`, `PLANNER_RESPONSE` (`content`/`thinking`/`tool_calls`), or tool/command
 * output entries that `transcript.jsonl` compacted with `truncated_fields`.
 */
const COMMAND_TOOL_NAME_RE = /^(?:run_command|execute_command|bash|shell|execute|command)$/i
const COMMAND_TOOL_TITLE_RE = /^(?:run_command|execute_command|bash|shell|execute|command)\b/i

/**
 * Single command-vs-tool classifier shared across Antigravity live ACP events,
 * ACP `session/load` replay, and local/remote `transcript.jsonl` parsing.
 * Trusts explicit ACP `kind` so file paths like `.../shell/...` in titles never
 * misclassify read/edit/search tools as shell command executions.
 */
export function isAntigravityCommandTool({
  name = '',
  kind = '',
  title = '',
  rawInput = null,
  prevType = '',
} = {}) {
  if (prevType === 'command_execution') return true
  if (rawInput && typeof rawInput === 'object' && typeof rawInput.CommandLine === 'string' && rawInput.CommandLine.trim()) {
    return true
  }
  const cleanKind = String(kind || '').trim().toLowerCase()
  if (cleanKind) {
    return cleanKind === 'execute'
  }
  const cleanName = String(name || '').trim()
  if (cleanName) {
    return COMMAND_TOOL_NAME_RE.test(cleanName)
  }
  return COMMAND_TOOL_TITLE_RE.test(String(title || '').trim())
}

export function parseAntigravityTranscriptJsonl(rawText = '', { fullLines = null } = {}) {
  const lines = String(rawText || '').split('\n')
  const turns = []
  let currentTurn = null
  let pendingTools = []
  let latestModel = ''
  let latestUsage = null
  const truncatedUserLineIndices = []
  const truncatedLineIndices = []

  const ensureTurn = (createdAt = null) => {
    if (!currentTurn) {
      currentTurn = {
        id: `transcript-turn-${turns.length + 1}`,
        status: 'completed',
        startedAt: createdAt || null,
        items: [],
      }
      turns.push(currentTurn)
    }
    return currentTurn
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    const type = String(entry.type || '').toUpperCase()
    const source = String(entry.source || '').toUpperCase()
    if (type === 'USER_INPUT' && (source === 'SYSTEM' || source === 'INTERNAL')) continue

    const truncatedFields = Array.isArray(entry.truncated_fields) ? entry.truncated_fields : []
    if (TRANSCRIPT_HYDRATE_TYPES.has(type) && truncatedFields.length > 0) {
      truncatedLineIndices.push(i)
      if (type === 'USER_INPUT' && truncatedFields.includes('content')) {
        truncatedUserLineIndices.push(i)
      }
      const rawFull = lookupFullTranscriptLine(fullLines, i)
      if (typeof rawFull === 'string' && rawFull.trim()) {
        try {
          const fullEntry = JSON.parse(rawFull)
          const stepMismatch =
            typeof entry.step_index === 'number' &&
            typeof fullEntry?.step_index === 'number' &&
            entry.step_index !== fullEntry.step_index
          if (fullEntry && typeof fullEntry === 'object' && !stepMismatch) {
            entry = { ...entry, ...fullEntry }
          }
        } catch {
          // Keep compact entry if full line is unreadable
        }
      }
    }

    const stepIdx = typeof entry.step_index === 'number' ? entry.step_index : i

    if (type === 'USER_INPUT') {
      const rawUserContent = entry.content || entry.text || ''
      const parsedUser = parseAntigravityUserInput(rawUserContent)
      const text = parsedUser.text
      const quotes = parsedUser.quotes
      if (!text && quotes.length === 0) continue
      pendingTools = []
      currentTurn = {
        id: `transcript-turn-${turns.length + 1}`,
        status: 'completed',
        startedAt: entry.created_at || null,
        items: [
          {
            id: `transcript-u-${stepIdx}`,
            type: 'user_message',
            text,
            ...(quotes.length > 0 ? { quotes } : {}),
            createdAt: entry.created_at || null,
          },
        ],
      }
      turns.push(currentTurn)
      continue
    }

    if (type === 'PLANNER_RESPONSE' || type === 'MODEL_RESPONSE' || type === 'ASSISTANT_MESSAGE') {
      const turn = ensureTurn(entry.created_at)
      if (typeof entry.model === 'string' && entry.model) latestModel = entry.model
      if (typeof entry.input_tokens === 'number' || typeof entry.output_tokens === 'number') {
        const inputTokens = Number(entry.input_tokens || 0)
        const outputTokens = Number(entry.output_tokens || 0)
        const cachedInputTokens = Number(entry.cache_read_tokens || 0)
        latestUsage = {
          inputTokens,
          outputTokens,
          cachedInputTokens,
          totalTokens: inputTokens + outputTokens + cachedInputTokens,
        }
      }

      const thinking = typeof entry.thinking === 'string' ? entry.thinking.trim() : ''
      if (thinking) {
        turn.items.push({
          id: `transcript-t-${stepIdx}`,
          type: 'reasoning',
          summary: '',
          text: thinking,
          streaming: false,
        })
      }

      const replyText =
        typeof entry.response === 'string'
          ? entry.response
          : typeof entry.text === 'string'
            ? entry.text
            : typeof entry.content === 'string'
              ? entry.content
              : ''
      if (replyText && replyText.trim()) {
        turn.items.push({
          id: `transcript-a-${stepIdx}`,
          type: 'assistant_message',
          text: replyText,
          streaming: false,
        })
      }

      const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : []
      for (let t = 0; t < toolCalls.length; t++) {
        const tc = toolCalls[t]
        if (!tc || typeof tc !== 'object') continue
        const toolName = String(tc.name || 'tool')
        const rawArgs = unwrapTranscriptArgs(tc.args || tc.arguments || {})
        const callId = String(tc.id || `transcript-tool-${stepIdx}-${t}`)
        const isCmd = isAntigravityCommandTool({ name: toolName, rawInput: rawArgs })
        let item
        if (isCmd) {
          const cmd =
            (rawArgs && typeof rawArgs === 'object'
              ? rawArgs.CommandLine || rawArgs.command || rawArgs.cmd
              : '') || toolName
          item = {
            id: callId,
            type: 'command_execution',
            command: String(cmd),
            cwd: (rawArgs && typeof rawArgs === 'object' && (rawArgs.Cwd || rawArgs.cwd)) || '',
            status: 'completed',
            exitCode: null,
            output: '',
          }
        } else {
          const summaryTitle =
            (rawArgs && typeof rawArgs === 'object' && (rawArgs.toolSummary || rawArgs.Description)) || toolName
          item = {
            id: callId,
            type: 'tool_call',
            name: toolName,
            title: String(summaryTitle),
            status: 'completed',
            arguments: rawArgs,
            output: '',
            locations: [],
          }
        }
        turn.items.push(item)
        pendingTools.push(item)
      }
      continue
    }

    if (type === 'GENERIC' || type === 'TOOL_RESULT' || type === 'COMMAND_OUTPUT') {
      const target = pendingTools.shift()
      if (target) {
        const out = typeof entry.content === 'string' ? entry.content : ''
        if (out) target.output = out
        if (typeof entry.exit_code === 'number') {
          target.exitCode = entry.exit_code
          if (entry.exit_code !== 0) target.status = 'failed'
        } else if (entry.status) {
          target.status = normalizeAcpStatus(entry.status)
        }
      }
    }
  }

  return {
    turns: turns.filter((t) => t.items.length > 0).map(normalizeTurn),
    model: latestModel,
    usage: latestUsage,
    truncatedLineIndices,
    truncatedUserLineIndices,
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
    this.localBrainDir = config.localBrainDir || ''
    this.probeRemoteAppDataDir =
      typeof config.probeRemoteAppDataDir === 'function' ? config.probeRemoteAppDataDir : null
    this._spawnProcess = typeof config.spawnProcess === 'function' ? config.spawnProcess : spawnStdioProcess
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
      userInputRequests: true,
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
    /** @type {Map<string, Promise<object>>} targetId -> in-flight connection promise (prevents duplicate spawns) */
    this._connecting = new Map()
    /** @type {Map<string, Promise<object>>} `${targetId}:${sessionId}` -> in-flight session/resume promise */
    this._attachingSessions = new Map()
    this.pendingPermissions = new Map()
    /** @type {Map<string, { targetId: string, sessionId: string, toolCallId: string, questions: Array<object> }>} */
    this.pendingQuestions = new Map()
    /** @type {Map<string, object>} `${targetId}:${sessionId}` -> session state */
    this.sessions = new Map()
    /** @type {Map<string, { title: string, cwd: string, updatedAt: string | null }>} */
    this.sessionMetaCache = new Map()
    this.resolvedLocalBinary = ''
    this.localVersion = ''
    this.cachedFallbackModels = []
    this._fallbackModelsInFlight = null
    this.cachedTiers = new Map()
    this.resolvedRemoteAppDataDirs = new Map()
    this._remoteAppDataDirInFlight = new Map()
    this.targetAuthErrors = new Map()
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
    this.remoteIdleTimeoutMs =
      typeof config.idleTimeoutMs === 'number'
        ? this.idleTimeoutMs
        : Math.max(this.idleTimeoutMs, 15 * 60_000)
    this._idleSweepTimer = null
  }

  get cachedTier() {
    return this.cachedTiers.get('local') || null
  }

  set cachedTier(value) {
    if (value) this.cachedTiers.set('local', value)
    else this.cachedTiers.delete('local')
  }

  _dropTargetConnection(targetId) {
    this._connecting.delete(targetId)
    const conn = this.connections.get(targetId)
    if (conn) {
      this.connections.delete(targetId)
      try { conn.rpc?.close?.() } catch {}
      try { conn.proc?.kill?.() } catch {}
    }
    const prefix = `${targetId}:`
    for (const k of [...this._attachingSessions.keys()]) {
      if (k.startsWith(prefix)) this._attachingSessions.delete(k)
    }
    for (const k of [...this.sessions.keys()]) {
      if (k.startsWith(prefix)) this.sessions.delete(k)
    }
    for (const k of [...this.sessionMetaCache.keys()]) {
      if (k.startsWith(prefix)) this.sessionMetaCache.delete(k)
    }
  }

  invalidateTarget(targetId) {
    if (!targetId) return
    this._dropTargetConnection(targetId)
    this.resolvedRemoteAppDataDirs.delete(targetId)
    for (const k of [...this._remoteAppDataDirInFlight.keys()]) {
      if (k === targetId || k.startsWith(`${targetId}:`)) {
        this._remoteAppDataDirInFlight.delete(k)
      }
    }
    this.targetAuthErrors.delete(targetId)
    this.cachedTiers.delete(targetId)
    this._quotaCache.delete(targetId)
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
      const limitMs = targetId === 'local' ? this.idleTimeoutMs : this.remoteIdleTimeoutMs
      if (limitMs > 0 && idleFor >= limitMs) {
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
        `CASE
          WHEN instr(preview, '<!-- uaw-branch-context:end -->') > 0
            THEN substr(preview, instr(preview, '<!-- uaw-branch-context:end -->') + 31, 260)
          WHEN instr(preview, '<!-- uaw-bot-context:end -->') > 0
            THEN substr(preview, instr(preview, '<!-- uaw-bot-context:end -->') + 28, 260)
          WHEN instr(preview, '</workspace_context>') > 0
            THEN substr(preview, instr(preview, '</workspace_context>') + 20, 260)
          ELSE substr(preview, 1, 260)
        END AS preview`,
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
        const cleanPreview = cleanSessionSnippet(r.preview || '', 240)
        const firstPreviewLine = cleanPreview ? cleanPreview.split(/\r?\n/)[0].slice(0, 90) : ''
        const title = cleanSessionSnippet(r.title || '', 160) || firstPreviewLine || 'Antigravity 会话'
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
          preview: cleanPreview,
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
    this.pendingQuestions.clear()
    for (const conn of this.connections.values()) {
      conn.rpc?.close()
      conn.proc?.kill?.()
    }
    this.connections.clear()
  }

  _sKey(targetId, sessionId) {
    return `${targetId}:${sessionId}`
  }

  async _probeRemoteAppDataDir(target) {
    if (this.probeRemoteAppDataDir) {
      const res = await this.probeRemoteAppDataDir(target)
      return {
        isDarwin: Boolean(res?.isDarwin),
        sharedDirExists: Boolean(res?.sharedDirExists),
        sharedAuth: Boolean(res?.sharedAuth || res?.isDarwin),
        cliAuth: Boolean(res?.cliAuth || res?.isDarwin),
      }
    }
    const sshArgs = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', ...buildSshControlArgs()]
    if (target.port) sshArgs.push('-p', String(target.port))
    if (target.identityFile) sshArgs.push('-i', String(target.identityFile))
    const dest = target.user ? `${target.user}@${target.host}` : target.host
    sshArgs.push(dest, buildRemoteAgyProbeScript())
    try {
      const { stdout } = await execFileAsync('ssh', sshArgs, { env: enrichedEnv(), timeout: 10_000 })
      return parseRemoteAgyProbeOutput(stdout)
    } catch {
      return {
        isDarwin: false,
        sharedDirExists: false,
        sharedAuth: false,
        cliAuth: false,
        probeFailed: true,
      }
    }
  }

  async _resolveRemoteAppDataDir(target, { force = false } = {}) {
    const targetId = target?.id || 'ssh'
    const rawConfigured = String(this.appDataDir || target?.agyAppDataDir || '').trim()
    const normalizedConfigured = rawConfigured.toLowerCase() === 'auto' ? '' : rawConfigured
    const cached = this.resolvedRemoteAppDataDirs.get(targetId)
    if (!force && cached && cached.configured === normalizedConfigured) {
      return cached
    }

    const inflightKey = `${targetId}:${normalizedConfigured}`
    const inflight = this._remoteAppDataDirInFlight.get(inflightKey)
    if (inflight && (!force || inflight.forced)) {
      return inflight.promise
    }

    const task = (async () => {
      const probe = await this._probeRemoteAppDataDir(target)
      const choice = chooseRemoteAgyAppDataDir({
        configured: normalizedConfigured,
        ...probe,
      })
      const resolved = {
        ...probe,
        ...choice,
        configured: normalizedConfigured,
        probedAt: Date.now(),
      }
      this.resolvedRemoteAppDataDirs.set(targetId, resolved)
      return resolved
    })()

    const record = { promise: task, forced: Boolean(force) }
    this._remoteAppDataDirInFlight.set(inflightKey, record)
    try {
      return await task
    } finally {
      if (this._remoteAppDataDirInFlight.get(inflightKey) === record) {
        this._remoteAppDataDirInFlight.delete(inflightKey)
      }
    }
  }

  async _syncRemoteAppDataDirConnection(target, { forceProbe = false } = {}) {
    if (!target || target.kind !== 'ssh') return null
    const targetId = target.id
    const prevMeta = this.resolvedRemoteAppDataDirs.get(targetId)
    const shouldReprobe = Boolean(
      forceProbe ||
        !prevMeta ||
        prevMeta.fallbackFromShared ||
        prevMeta.sharedNeedsAuth ||
        this.targetAuthErrors.has(targetId),
    )
    const nextMeta = await this._resolveRemoteAppDataDir(target, { force: shouldReprobe })
    const existingConn = this.connections.get(targetId)
    if (existingConn && existingConn.ready) {
      if ((existingConn.appDataDir || '') !== (nextMeta.appDataDir || '') && !this._hasBusyWork(targetId)) {
        this.hostApi?.logDiagnostic(
          'info',
          `[${targetId}] Switching remote agy app-data-dir from "${existingConn.appDataDir || 'antigravity-cli'}" to "${nextMeta.effectiveDirName}"`,
        )
        this._dropTargetConnection(targetId)
        this.targetAuthErrors.delete(targetId)
      } else {
        existingConn.remoteAppDataMeta = nextMeta
      }
    }
    return nextMeta
  }

  _handleAcpRpcError(targetId, conn, err) {
    if (!isAcpAuthError(err)) throw err
    const effectiveDir = conn?.appDataDir || 'antigravity-cli'
    const agyBin = conn?.binaryUsed || conn?.target?.agyBin || 'agy'
    const loginCommand = formatRemoteAgyLoginCommand({ agyBin, appDataDir: effectiveDir })
    const isSsh = conn?.target?.kind === 'ssh'
    const friendlyMsg = isSsh
      ? `远端 Antigravity（${effectiveDir}）需要登录认证；请在远端服务器执行：${loginCommand}`
      : `Antigravity（${effectiveDir}）需要登录认证；请执行：${loginCommand}`
    this.targetAuthErrors.set(targetId, {
      appDataDir: effectiveDir,
      message: friendlyMsg,
      loginCommand,
      at: Date.now(),
    })
    this.hostApi?.emitRuntimeStatus?.(targetId, {
      state: 'auth_required',
      available: true,
      authenticated: false,
      version: conn?.initResult?.agentInfo?.version || (isSsh ? 'acp' : this.localVersion || 'acp'),
      binary: conn?.binaryUsed || '',
      appDataDir: effectiveDir,
      sharedDirExists: Boolean(conn?.remoteAppDataMeta?.sharedDirExists),
      sharedDirNeedsAuth: effectiveDir === 'antigravity',
      fallbackFromShared: false,
      loginCommand,
      error: friendlyMsg,
      detail: friendlyMsg,
      account: {
        type: 'google',
        planType: '',
        tierId: '',
        authMethods: (conn?.initResult?.authMethods || []).map((m) => m.name || m.id),
      },
      transport: conn?.target?.kind || 'local',
      pid: conn?.proc?.transportInfo?.pid || null,
    })
    const wrapped = new Error(friendlyMsg)
    wrapped.code = err?.code ?? -32000
    wrapped.cause = err
    throw wrapped
  }

  async _ensureConnection(targetId = 'local') {
    const existing = this.connections.get(targetId)
    if (existing && existing.ready && !existing.rpc.closed) {
      existing.lastActivityAt = Date.now()
      return existing
    }
    const inFlight = this._connecting.get(targetId)
    if (inFlight) {
      return inFlight
    }

    const target = this.hostApi?.getTarget?.(targetId) || { id: 'local', kind: 'local' }
    if (target.kind === 'ws') {
      throw new Error('Antigravity CLI 当前支持本机 (local) 与远程 SSH (ssh) 目标，暂不支持直接 WebSocket')
    }

    let conn = null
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
      let remoteAppDataMeta = null
      if (!effectiveAppDataDir && target.kind === 'local') {
        if (!this.resolvedLocalAppDataDir) {
          this.resolvedLocalAppDataDir = await detectDefaultAppDataDir()
        }
        effectiveAppDataDir = this.resolvedLocalAppDataDir
      } else if (target.kind === 'ssh') {
        remoteAppDataMeta = await this._resolveRemoteAppDataDir(target)
        effectiveAppDataDir = remoteAppDataMeta.appDataDir
      }
      if (effectiveAppDataDir) acpArgs.push('--app-data-dir', effectiveAppDataDir)
      // Spawn local `agy acp` from homedir() so unbound conversations without a saved workspace
      // do not falsely inherit the DSH launcher's project directory in `session/list`.
      const proc = this._spawnProcess({
        target,
        command: binaryUsed,
        args: acpArgs,
        cwd: target.kind === 'local' ? homedir() : undefined,
      })
      const rpc = new JsonRpcClient({ label: `antigravity:${targetId}` })
      rpc.attachStreams(proc.stdout, proc.stdin, proc.stderr, () => proc.kill())

      conn = {
        targetId,
        target,
        rpc,
        proc,
        binaryUsed,
        appDataDir: effectiveAppDataDir || '',
        remoteAppDataMeta,
        authVerified: false,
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

    this._connecting.set(targetId, connecting)
    try {
      return await connecting
    } catch (err) {
      if (conn && this.connections.get(targetId) === conn) {
        this.connections.delete(targetId)
        try { conn.rpc?.close?.() } catch {}
        try { conn.proc?.kill?.() } catch {}
      }
      throw err
    } finally {
      if (this._connecting.get(targetId) === connecting) {
        this._connecting.delete(targetId)
      }
    }
  }

  _settleOpenToolCalls(targetId, sessionId, state, turnId) {
    if (!state?.toolCalls || state.toolCalls.size === 0) return
    const pendingAskId = state.pendingAskQuestion?.toolCallId || ''
    for (const [callId, item] of state.toolCalls.entries()) {
      if (!item || (pendingAskId && callId === pendingAskId)) continue
      if (isActiveItemStatus(item.status)) {
        const settled = { ...item, status: 'completed' }
        state.toolCalls.set(callId, settled)
        this.hostApi?.emitSessionEvent(targetId, sessionId, {
          type: 'item.upsert',
          turnId,
          item: settled,
        })
      }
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
        state.activeThoughtItemId = null
        this._settleOpenToolCalls(targetId, sessionId, state, turnId)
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
        state.activeMsgItemId = null
        this._settleOpenToolCalls(targetId, sessionId, state, turnId)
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
        const prev = state.toolCalls?.get(callId) || {}
        const diffs = extractAcpToolDiffs(update.content)
        const textOut = extractAcpContentText(update.content)
        const hasExplicitStatus =
          update.status !== undefined && update.status !== null && String(update.status).trim() !== ''
        const isBash = isAntigravityCommandTool({
          name: update.name || prev.name || '',
          kind: update.kind || '',
          title: update.title || prev.title || '',
          rawInput: update.rawInput ?? update.args ?? null,
          prevType: prev.type || '',
        })
        const nextStatus = hasExplicitStatus
          ? normalizeAcpStatus(update.status)
          : kind === 'tool_call_update' && update.rawOutput !== undefined
            ? 'completed'
            : normalizeAcpStatus(prev.status || 'in_progress')

        if (diffs.length > 0 || (prev.type === 'file_change' && !isBash)) {
          const item = {
            id: callId,
            type: 'file_change',
            status: hasExplicitStatus
              ? normalizeAcpStatus(update.status)
              : kind === 'tool_call_update'
                ? 'completed'
                : normalizeAcpStatus(prev.status || 'completed'),
            changes: diffs.length > 0 ? diffs : prev.changes || [],
          }
          if (!state.toolCalls) state.toolCalls = new Map()
          state.toolCalls.set(callId, item)
          this.hostApi?.emitSessionEvent(targetId, sessionId, {
            type: 'item.upsert',
            turnId,
            item,
          })
        } else if (isBash) {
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
            status: nextStatus,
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
          const item = {
            id: callId,
            type: 'tool_call',
            name: update.name || update.kind || prev.name || 'tool',
            title: update.title || prev.title || 'Tool Call',
            status: nextStatus,
            arguments: update.rawInput ?? update.args ?? prev.arguments ?? null,
            output: textOut || (update.rawOutput ? JSON.stringify(update.rawOutput, null, 2) : prev.output || ''),
            locations: Array.isArray(update.locations) ? update.locations : prev.locations || [],
          }
          if (!state.toolCalls) state.toolCalls = new Map()
          state.toolCalls.set(callId, item)
          const askPayload = extractAskQuestionPayload(update) || extractAskQuestionPayload(item)
          if (askPayload) {
            const rawStatus = String(update.status || '').toLowerCase()
            if (rawStatus === 'completed' || rawStatus === 'cancelled' || rawStatus === 'canceled') {
              if (state.pendingAskQuestion?.toolCallId === askPayload.toolCallId) {
                state.pendingAskQuestion = null
              }
            } else {
              state.pendingAskQuestion = askPayload
            }
          }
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
      const attachments = extractAcpContentAttachments(update.content)
      if (!collector.currentTurn || collector.lastKind !== 'user') {
        collector.currentTurn = {
          id: `replay-turn-${collector.turns.length + 1}`,
          status: 'completed',
          items: [
            {
              id: `replay-u-${collector.turns.length + 1}`,
              type: 'user_message',
              text,
              ...(attachments.length ? { attachments } : {}),
            },
          ],
        }
        collector.turns.push(collector.currentTurn)
      } else {
        const uItem = collector.currentTurn.items[0]
        if (text) uItem.text += text
        if (attachments.length) {
          uItem.attachments = [...(Array.isArray(uItem.attachments) ? uItem.attachments : []), ...attachments]
        }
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
      const rawInput = update.rawInput ?? update.args ?? existing?.arguments ?? null
      const isCmd = isAntigravityCommandTool({
        name: update.name || existing?.name || '',
        kind: update.kind || '',
        title: update.title || existing?.title || '',
        rawInput,
        prevType: existing?.type || '',
      })
      const next = diffs.length
        ? { id: callId, type: 'file_change', status: normalizeAcpStatus(update.status), changes: diffs }
        : isCmd
          ? {
              id: callId,
              type: 'command_execution',
              command: String(rawInput?.CommandLine || rawInput?.command || update.title || existing?.command || 'command'),
              cwd: rawInput?.Cwd || '',
              status: normalizeAcpStatus(update.status || existing?.status || 'completed'),
              exitCode: typeof update.rawOutput?.exitCode === 'number' ? update.rawOutput.exitCode : existing?.exitCode ?? null,
              output: textOut || (typeof update.rawOutput === 'string' ? update.rawOutput : existing?.output || ''),
            }
          : {
              id: callId,
              type: 'tool_call',
              name: update.name || update.kind || existing?.name || 'tool',
              title: update.title || existing?.title || 'Tool Call',
              status: normalizeAcpStatus(update.status || existing?.status || 'completed'),
              arguments: rawInput,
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
      // (never auto-approve interactive ask_question prompts)
      const isAskQuestionPerm = Boolean(extractAskQuestionPayload(toolCall))
      const sessionState = this.sessions.get(this._sKey(targetId, sessionId))
      const activeProfile = sessionState?.permissionProfile || this.defaultConfig?.permissionProfile || ''
      if (activeProfile === 'full-access' && !isAskQuestionPerm) {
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

  _rememberDismissedQuestion(state, toolCallId, signature = '') {
    if (!state) return
    if (toolCallId) {
      if (!state.dismissedQuestionCallIds) state.dismissedQuestionCallIds = new Set()
      state.dismissedQuestionCallIds.add(toolCallId)
    }
    if (signature) {
      if (!state.dismissedQuestionSignatures) state.dismissedQuestionSignatures = new Set()
      state.dismissedQuestionSignatures.add(signature)
    }
  }

  _clearPendingQuestionsForSession(targetId, sessionId, { reason = 'superseded', rememberDismissed = false } = {}) {
    const sKey = this._sKey(targetId, sessionId)
    const state = this.sessions.get(sKey)
    for (const [reqId, pending] of [...this.pendingQuestions.entries()]) {
      if (pending.targetId === targetId && pending.sessionId === sessionId) {
        this.pendingQuestions.delete(reqId)
        if (rememberDismissed && state) {
          this._rememberDismissedQuestion(state, pending.toolCallId, pending.signature)
        }
        this.hostApi?.resolvePendingRequest(reqId, { reason })
      }
    }
  }

  _registerPendingAskQuestion(targetId, sessionId, askPayload) {
    if (!askPayload?.questions?.length) return null
    const toolCallId = String(askPayload.toolCallId || `ask-${Date.now()}`)
    const signature = askQuestionSignature(askPayload.questions)
    const sKey = this._sKey(targetId, sessionId)
    const state = this.sessions.get(sKey)
    if (state?.dismissedQuestionCallIds?.has(toolCallId)) return null
    if (signature && state?.dismissedQuestionSignatures?.has(signature)) return null

    // Avoid duplicate registration for the same ask_question call even when fast
    // transcript reloads synthesize a different toolCallId (e.g. `call_...` vs `transcript-tool-55-0`).
    for (const [existingId, pending] of this.pendingQuestions.entries()) {
      if (
        pending.targetId === targetId &&
        pending.sessionId === sessionId &&
        (pending.toolCallId === toolCallId || (signature && pending.signature === signature))
      ) {
        return existingId
      }
    }
    this._clearPendingQuestionsForSession(targetId, sessionId, { reason: 'replaced' })

    const requestId = `agy-q-${targetId}-${toolCallId}`
    this.pendingQuestions.set(requestId, {
      targetId,
      sessionId,
      toolCallId,
      signature,
      questions: askPayload.questions,
    })
    this.hostApi?.registerPendingRequest({
      requestId,
      kind: 'user_input',
      nextTurnReply: true,
      targetId,
      nativeSessionId: sessionId,
      title: 'Antigravity 需要你的选择',
      questions: askPayload.questions,
    })
    return requestId
  }

  async respondUserInput(requestId, answers = {}) {
    const pending = this.pendingQuestions.get(requestId)
    if (!pending) throw new Error(`Antigravity 问答请求不存在或已处理: ${requestId}`)

    if (answers && answers.__dismissed === true) {
      this.pendingQuestions.delete(requestId)
      const state = this.sessions.get(this._sKey(pending.targetId, pending.sessionId))
      this._rememberDismissedQuestion(state, pending.toolCallId, pending.signature)
      this.hostApi?.resolvePendingRequest(requestId, { dismissed: true })
      return
    }

    const replyText = formatAntigravityQuestionReply(pending.questions, answers)
    if (!replyText) {
      throw new Error('请至少选择或填写一项回答')
    }

    this.pendingQuestions.delete(requestId)
    const state = this.sessions.get(this._sKey(pending.targetId, pending.sessionId))
    this._rememberDismissedQuestion(state, pending.toolCallId)
    this.hostApi?.resolvePendingRequest(requestId, { answers })

    if (typeof this.hostApi?.sendSessionPrompt === 'function') {
      await this.hostApi.sendSessionPrompt(pending.targetId, pending.sessionId, { text: replyText })
    } else {
      await this.sendPrompt(pending.sessionId, { text: replyText }, { targetId: pending.targetId })
    }
  }

  async _runAgyCli(args, targetId = 'local', timeoutMs = 15_000) {
    const target = this.hostApi?.getTarget?.(targetId) || { id: 'local', kind: 'local' }
    if (target.kind === 'ssh') {
      const agyBin = target.agyBin || 'agy'
      const sshArgs = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', ...buildSshControlArgs()]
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
    if (this._fallbackModelsInFlight) return this._fallbackModelsInFlight
    const task = (async () => {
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
    })()
    this._fallbackModelsInFlight = task
    try {
      return await task
    } finally {
      if (this._fallbackModelsInFlight === task) {
        this._fallbackModelsInFlight = null
      }
    }
  }

  _getFastCachedConfig(targetId = 'local', nativeSessionId = null, modelHint = '', effortHint = '') {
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
    for (const s of this.sessions.values()) {
      if (s.config) {
        return applyUnifiedPermissionToConfig(
          'antigravity',
          {
            ...s.config,
            current: {
              ...s.config.current,
              ...(modelHint ? { model: modelHint } : this.defaultConfig.model ? { model: this.defaultConfig.model } : {}),
              ...(effortHint ? { effort: effortHint } : this.defaultConfig.effort ? { effort: this.defaultConfig.effort } : {}),
              ...(this.defaultConfig.mode ? { mode: this.defaultConfig.mode } : {}),
            },
            syncContract: this.syncContract,
          },
          { profileOverride: this.defaultConfig.permissionProfile || '' },
        )
      }
    }
    const baseModels = this.cachedFallbackModels.length
      ? this.cachedFallbackModels
      : modelHint
        ? [{ id: modelHint, name: modelHint, description: '' }]
        : []
    if (!this.cachedFallbackModels.length && targetId === 'local' && !this.binaryOverride) {
      // Warm fallback model catalog in background without blocking local transcript display.
      void this._fetchFallbackModels(targetId).catch(() => {})
    }
    const parsed = parseAcpConfigOptions([], null, null, baseModels)
    return applyUnifiedPermissionToConfig(
      'antigravity',
      {
        ...parsed,
        current: {
          ...parsed.current,
          ...(modelHint ? { model: modelHint } : this.defaultConfig.model ? { model: this.defaultConfig.model } : {}),
          ...(effortHint ? { effort: effortHint } : this.defaultConfig.effort ? { effort: this.defaultConfig.effort } : {}),
          ...(this.defaultConfig.mode ? { mode: this.defaultConfig.mode } : {}),
        },
        syncContract: this.syncContract,
      },
      { profileOverride: this.defaultConfig.permissionProfile || '' },
    )
  }

  async _readLocalSessionMetaSingle(nativeSessionId) {
    const resolvedDbPath =
      this.localSessionDbPath || join(homedir(), '.gemini', 'antigravity', 'conversation_summaries.db')
    if (!existsSync(resolvedDbPath)) return null
    let db = null
    try {
      const { DatabaseSync } = await import('node:sqlite')
      db = new DatabaseSync(resolvedDbPath, { readOnly: true })
      const row = db
        .prepare(
          'SELECT title, workspace_uris, last_modified_time FROM conversation_summaries WHERE conversation_id = ? LIMIT 1',
        )
        .get(nativeSessionId)
      if (!row) return null
      let cwd = ''
      if (row.workspace_uris) {
        try {
          const uris = JSON.parse(row.workspace_uris)
          if (Array.isArray(uris) && uris.length > 0 && typeof uris[0] === 'string') {
            cwd = uris[0].startsWith('file://') ? fileURLToPath(uris[0]) : uris[0]
          }
        } catch {}
      }
      let updatedAt = null
      if (row.last_modified_time) {
        const ts = Date.parse(String(row.last_modified_time).replace(' ', 'T'))
        updatedAt = Number.isFinite(ts) ? new Date(ts).toISOString() : String(row.last_modified_time)
      }
      const meta = { title: row.title || 'Antigravity 会话', cwd, updatedAt }
      this.sessionMetaCache.set(this._sKey('local', nativeSessionId), meta)
      return meta
    } catch {
      return null
    } finally {
      try { db?.close() } catch {}
    }
  }

  async _parseLocalTranscriptFile(nativeSessionId) {
    const brainRoot = this.localBrainDir || join(homedir(), '.gemini', 'antigravity', 'brain')
    const logsDir = join(brainRoot, nativeSessionId, '.system_generated', 'logs')
    const transcriptPath = join(logsDir, 'transcript.jsonl')
    const fullPath = join(logsDir, 'transcript_full.jsonl')
    const MAX_LOCAL_TRANSCRIPT_BYTES = 32 * 1024 * 1024
    if (!existsSync(transcriptPath)) {
      if (!existsSync(fullPath)) return null
      const fullStat = await stat(fullPath)
      if (!fullStat.isFile() || fullStat.size === 0 || fullStat.size > MAX_LOCAL_TRANSCRIPT_BYTES) return null
      const fullRaw = await readFile(fullPath, 'utf8')
      return { parsed: parseAntigravityTranscriptJsonl(fullRaw), stat: fullStat }
    }
    const st = await stat(transcriptPath)
    if (!st.isFile() || st.size === 0 || st.size > MAX_LOCAL_TRANSCRIPT_BYTES) return null
    const raw = await readFile(transcriptPath, 'utf8')
    let parsed = parseAntigravityTranscriptJsonl(raw)
    if (parsed.truncatedLineIndices?.length > 0 && existsSync(fullPath)) {
      try {
        const fullStat = await stat(fullPath)
        if (fullStat.isFile() && fullStat.size > 0) {
          const fullLineMap = await readSelectedTranscriptLines(fullPath, parsed.truncatedLineIndices)
          if (fullLineMap.size > 0) {
            parsed = parseAntigravityTranscriptJsonl(raw, { fullLines: fullLineMap })
          }
        }
      } catch {
        // Non-fatal: keep compact transcript parse
      }
    }
    return { parsed, stat: st }
  }

  async _readLocalSessionFast(nativeSessionId, { cwd = '' } = {}) {
    try {
      const loaded = await this._parseLocalTranscriptFile(nativeSessionId)
      if (!loaded || !loaded.parsed.turns.length) return null
      const { parsed, stat: st } = loaded

      const sKey = this._sKey('local', nativeSessionId)
      let cachedMeta = this.sessionMetaCache.get(sKey)
      if (!cachedMeta) {
        cachedMeta = await this._readLocalSessionMetaSingle(nativeSessionId)
      }
      const existing = this.sessions.get(sKey)
      const effectiveCwd = cwd || existing?.cwd || cachedMeta?.cwd || homedir()
      const effectiveTitle =
        (existing?.title && existing.title !== 'Antigravity 会话' ? existing.title : '') ||
        cachedMeta?.title ||
        'Antigravity 会话'

      const modelMatch = parsed.model
        ? /^(.*?)-(low|medium|high|xhigh|max)$/i.exec(parsed.model)
        : null
      const baseModelHint = modelMatch ? modelMatch[1] : (parsed.model || '')
      const effortHint = modelMatch ? modelMatch[2].toLowerCase() : ''
      const config = this._getFastCachedConfig('local', nativeSessionId, baseModelHint, effortHint)

      const prev = existing || {
        cwd: effectiveCwd,
        title: effectiveTitle,
        commands: [],
        config: null,
        turns: [],
      }
      prev.cwd = effectiveCwd
      prev.title = effectiveTitle
      // Do not retain bulky turn arrays inside provider RAM; AgentHub owns the bounded RAM/SSD cache.
      prev.turns = []
      prev.loadedAt = Date.now()
      prev.loadedSource = 'local-transcript'
      this.sessions.set(sKey, prev)

      if (!prev.activeTurnId) {
        const unanswered = findUnansweredAskQuestion(parsed.turns || [])
        if (unanswered) {
          this._registerPendingAskQuestion('local', nativeSessionId, unanswered)
        } else {
          this._clearPendingQuestionsForSession('local', nativeSessionId, { reason: 'answered_externally' })
        }
      }

      return {
        nativeSessionId,
        title: effectiveTitle,
        cwd: effectiveCwd,
        updatedAt: cachedMeta?.updatedAt || st.mtime?.toISOString?.() || new Date().toISOString(),
        status: prev.activeTurnId ? 'running' : 'idle',
        model: config.current.model || baseModelHint || null,
        effort: config.current.effort,
        mode: config.current.mode,
        usage: parsed.usage || null,
        turns: parsed.turns,
        config,
        commands: prev.commands || [],
      }
    } catch {
      return null
    }
  }

  async _ensureAcpSessionAttached(nativeSessionId, { targetId = 'local', cwd = '' } = {}) {
    const conn = await this._ensureConnection(targetId)
    const sKey = this._sKey(targetId, nativeSessionId)
    if (conn.loadedSessions?.has(nativeSessionId) && this.sessions.has(sKey)) {
      return this.sessions.get(sKey)
    }
    const inFlight = this._attachingSessions.get(sKey)
    if (inFlight) {
      return inFlight
    }
    const task = (async () => {
      const existing = this.sessions.get(sKey)
      const cachedMeta = this.sessionMetaCache.get(sKey)
      const isLocal = !conn.target || conn.target.kind === 'local'
      const effectiveCwd = cwd || existing?.cwd || cachedMeta?.cwd || (isLocal ? homedir() : conn.target?.remoteCwd || '.')
      const mcpServers = this._localMcpServers(targetId)
      try {
        const resumeRes = await conn.rpc.request(
          'session/resume',
          { sessionId: nativeSessionId, cwd: effectiveCwd, mcpServers },
          { timeoutMs: 15_000 },
        )
        conn.authVerified = true
        this.targetAuthErrors.delete(targetId)
        if (resumeRes?._meta?.antigravity?.tier) {
          this.cachedTiers.set(targetId, resumeRes._meta.antigravity.tier)
        }
        conn.loadedSessions?.add(nativeSessionId)
        const state = existing || {
          cwd: effectiveCwd,
          title: cachedMeta?.title || 'Antigravity 会话',
          commands: [],
          config: null,
          turns: [],
        }
        state.cwd = effectiveCwd
        if (resumeRes?.configOptions || resumeRes?.models || resumeRes?.modes) {
          state.config = {
            ...parseAcpConfigOptions(resumeRes.configOptions, resumeRes.models, resumeRes.modes, this.cachedFallbackModels),
            syncContract: this.syncContract,
          }
        }
        this.sessions.set(sKey, state)
        return state
      } catch (err) {
        if (isAcpAuthError(err)) {
          this._handleAcpRpcError(targetId, conn, err)
        }
        await this.loadSession(nativeSessionId, { targetId, cwd: effectiveCwd, forceAcp: true })
        return this.sessions.get(sKey)
      }
    })()
    this._attachingSessions.set(sKey, task)
    try {
      return await task
    } finally {
      if (this._attachingSessions.get(sKey) === task) {
        this._attachingSessions.delete(sKey)
      }
    }
  }

  async prewarm({ targetId = 'local', nativeSessionId = '', cwd = '' } = {}) {
    await this._ensureConnection(targetId)
    if (nativeSessionId) {
      await this._ensureAcpSessionAttached(nativeSessionId, { targetId, cwd })
    }
  }

  async getRuntimeStatus(targetId = 'local') {
    if (this._canUseLocalDiskFastPath(targetId)) {
      const fast = await this._readLocalStatusFast()
      if (fast) return fast
    }
    try {
      const target = this.hostApi?.getTarget?.(targetId) || { id: 'local', kind: 'local' }
      if (target.kind === 'ssh') {
        await this._syncRemoteAppDataDirConnection(target, { forceProbe: false })
      }
      const conn = await this._ensureConnection(targetId)
      const tier = this.cachedTiers.get(targetId) || null
      const cachedQuota = this._quotaCache.get(targetId)?.data || null
      let quotaOk = Boolean(cachedQuota && cachedQuota.status === 'SUCCESS')
      let localAuthHint = false
      const isSsh = conn.target?.kind === 'ssh'
      const effectiveDirName = conn.appDataDir || 'antigravity-cli'
      const remoteMeta = isSsh ? conn.remoteAppDataMeta || this.resolvedRemoteAppDataDirs.get(targetId) || null : null
      const authErr = this.targetAuthErrors.get(targetId) || null
      const hasActiveAuthErr = Boolean(authErr && authErr.appDataDir === effectiveDirName)

      if (!isSsh) {
        if (!quotaOk && !tier && targetId === 'local') {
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
        }
      } else if (effectiveDirName !== 'antigravity' && !hasActiveAuthErr && !quotaOk && !tier && !remoteMeta?.cliAuth && !conn.authVerified) {
        // `agy usage --json` inspects `antigravity-cli` only; use it as auth signal only when running against `antigravity-cli`.
        try {
          const q = await this.refreshQuota(targetId)
          quotaOk = Boolean(q && q.status === 'SUCCESS')
        } catch {
          quotaOk = false
        }
      }

      let isAuthed = false
      if (hasActiveAuthErr) {
        isAuthed = false
      } else if (isSsh && effectiveDirName === 'antigravity') {
        isAuthed = Boolean(conn.authVerified || tier || remoteMeta?.isDarwin || remoteMeta?.sharedAuth)
      } else if (isSsh) {
        isAuthed = Boolean(conn.authVerified || tier || remoteMeta?.cliAuth || quotaOk)
      } else {
        isAuthed = Boolean(conn.authVerified || quotaOk || tier || localAuthHint)
      }

      let loginCommand = ''
      let detail = ''
      let error = ''
      if (isSsh && !isAuthed) {
        loginCommand =
          authErr?.loginCommand ||
          formatRemoteAgyLoginCommand({
            agyBin: conn.binaryUsed || conn.target?.agyBin || 'agy',
            appDataDir: effectiveDirName,
          })
        error =
          authErr?.message ||
          `远端 Antigravity（${effectiveDirName}）未登录；请在远端服务器执行：${loginCommand}`
        detail = error
      } else if (isSsh && remoteMeta?.fallbackFromShared) {
        loginCommand = formatRemoteAgyLoginCommand({
          agyBin: conn.binaryUsed || conn.target?.agyBin || 'agy',
          appDataDir: 'antigravity',
        })
        detail = `当前已连接 antigravity-cli（可正常对话）；检测到远端 ~/.gemini/antigravity 存在 IDE/Hub 会话但尚未完成 CLI 登录，无法同步这些会话。请在远端执行：${loginCommand} 后重新同步`
      }

      const sharedDirNeedsAuth = Boolean(
        remoteMeta?.sharedNeedsAuth && !(effectiveDirName === 'antigravity' && conn.authVerified),
      )

      return {
        state: isAuthed ? 'ready' : 'auth_required',
        available: true,
        authenticated: isAuthed,
        version: conn.initResult?.agentInfo?.version || (isSsh ? 'acp' : this.localVersion || 'acp'),
        binary: conn.binaryUsed,
        appDataDir: effectiveDirName,
        ...(isSsh
          ? {
              sharedDirExists: Boolean(remoteMeta?.sharedDirExists),
              sharedDirNeedsAuth,
              fallbackFromShared: Boolean(remoteMeta?.fallbackFromShared),
            }
          : {}),
        ...(loginCommand ? { loginCommand } : {}),
        ...(detail ? { detail } : {}),
        ...(error ? { error } : {}),
        account: {
          type: 'google',
          planType: isAuthed
            ? tier?.name || (quotaOk || remoteMeta?.cliAuth || remoteMeta?.sharedAuth ? 'Google Account (已登录)' : localAuthHint ? 'Google Account' : 'Google Account')
            : '',
          tierId: isAuthed ? tier?.id || '' : '',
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
      await this._ensureAcpSessionAttached(nativeSessionId, { targetId }).catch(() => {})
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

    const hasLiveAcpConfig = Array.isArray(state.config?.rawConfigOptions) && state.config.rawConfigOptions.length > 0
    const needModel = Boolean(patch.model && (!hasLiveAcpConfig || state.config?.current?.model !== patch.model))
    const targetMode = nativePerm?.mode || patch.mode || ''
    if (nativePerm?.mode) {
      state.permissionProfile = nativePerm.profile
    }
    const needMode = Boolean(targetMode && (!hasLiveAcpConfig || state.config?.current?.mode !== targetMode))
    const initialNeedEffort = Boolean(patch.effort && (!hasLiveAcpConfig || state.config?.current?.effort !== patch.effort))

    if (needModel) {
      // Run model & orthogonal mode updates in parallel; only adjust thought_level afterwards if model change didn't already satisfy it
      await Promise.all([
        applyOpt('model', patch.model),
        ...(needMode ? [applyOpt('mode', targetMode)] : []),
      ])
      if (patch.effort) {
        const afterModelCur = latestOptions
          ? parseAcpConfigOptions(latestOptions, null, null, this.cachedFallbackModels).current
          : state.config?.current
        if (!latestOptions || afterModelCur?.effort !== patch.effort) {
          await applyOpt('thought_level', patch.effort)
        }
      }
    } else if (initialNeedEffort || needMode) {
      await Promise.all([
        ...(initialNeedEffort ? [applyOpt('thought_level', patch.effort)] : []),
        ...(needMode ? [applyOpt('mode', targetMode)] : []),
      ])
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

  async listSessions({ targetId = 'local', workspacePaths = null, force = false } = {}) {
    if (this._canUseLocalSessionDbFastPath(targetId)) {
      const fast = await this._readLocalSessionsFast({ workspacePaths })
      if (fast) return fast
    }
    const target = this.hostApi?.getTarget?.(targetId) || { id: 'local', kind: 'local' }
    if (target.kind === 'ssh') {
      await this._syncRemoteAppDataDirConnection(target, { forceProbe: Boolean(force) })
    }
    const conn = await this._ensureConnection(targetId)
    const rows = []
    const seen = new Set()
    let cursor
    try {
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
    } catch (err) {
      this._handleAcpRpcError(targetId, conn, err)
    }
    conn.authVerified = true
    this.targetAuthErrors.delete(targetId)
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
    let res
    try {
      res = await conn.rpc.request('session/new', {
        cwd: effectiveCwd,
        mcpServers,
      })
    } catch (err) {
      this._handleAcpRpcError(targetId, conn, err)
    }
    const sessionId = res?.sessionId
    if (!sessionId) throw new Error('Antigravity ACP 未返回 sessionId')
    conn.authVerified = true
    this.targetAuthErrors.delete(targetId)
    conn.loadedSessions?.add(sessionId)

    if (res?._meta?.antigravity?.tier) {
      this.cachedTiers.set(targetId, res._meta.antigravity.tier)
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
      loadedAt: Date.now(),
      loadedSource: 'acp',
    })

    // Apply requested overrides ONLY when ACP session defaults actually differ (avoids redundant round-trips on createSession)
    const desiredModel = model || this.defaultConfig.model
    const desiredEffort = effort || this.defaultConfig.effort
    const desiredMode = mode || (desiredProfile ? toNativePermission('antigravity', desiredProfile).mode : this.defaultConfig.mode)
    const needModel = Boolean(desiredModel && desiredModel !== config.current.model)
    const needEffort = Boolean(desiredEffort && desiredEffort !== config.current.effort)
    const needMode = Boolean(desiredMode && desiredMode !== config.current.mode)
    if (needModel || needEffort || needMode) {
      config = await this.updateConfig(
        {
          ...(needModel ? { model: desiredModel } : {}),
          ...(needEffort ? { effort: desiredEffort } : {}),
          ...(desiredProfile ? { permissionProfile: desiredProfile } : {}),
          ...(needMode ? { mode: desiredMode } : {}),
        },
        targetId,
        sessionId,
      )
    } else if (desiredProfile) {
      config = applyUnifiedPermissionToConfig('antigravity', config, { profileOverride: desiredProfile })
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

  async _readRemoteSessionFast(targetId, nativeSessionId, { cwd = '' } = {}) {
    if (!/^[A-Za-z0-9._-]{4,128}$/.test(String(nativeSessionId || ''))) return null
    const target = this.hostApi?.getTarget?.(targetId)
    if (!target || target.kind !== 'ssh' || !target.host || this.probeRemoteAppDataDir) return null
    const sshArgs = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', ...buildSshControlArgs()]
    if (target.port) sshArgs.push('-p', String(target.port))
    if (target.identityFile) sshArgs.push('-i', String(target.identityFile))
    const dest = target.user ? `${target.user}@${target.host}` : target.host
    const preferredDir =
      this.resolvedRemoteAppDataDirs.get(targetId)?.effectiveDirName ||
      this.connections.get(targetId)?.appDataDir ||
      'antigravity'
    const dirs = preferredDir === 'antigravity-cli' ? ['antigravity-cli', 'antigravity'] : ['antigravity', 'antigravity-cli']
    const script = buildRemoteAntigravityTranscriptScript(dirs, nativeSessionId)
    sshArgs.push(dest, script)
    try {
      const { stdout } = await execFileAsync('ssh', sshArgs, {
        env: enrichedEnv(),
        timeout: 8000,
        encoding: 'buffer',
        maxBuffer: 64 * 1024 * 1024,
      })
      if (!stdout || !stdout.length) return null
      const raw = gunzipSync(stdout).toString('utf8')
      const parsed = parseAntigravityTranscriptJsonl(raw)
      if (!parsed.turns.length) return null

      const sKey = this._sKey(targetId, nativeSessionId)
      const cachedMeta = this.sessionMetaCache.get(sKey)
      const existing = this.sessions.get(sKey)
      const effectiveCwd = cwd || existing?.cwd || cachedMeta?.cwd || target.remoteCwd || '.'
      const effectiveTitle =
        (existing?.title && existing.title !== 'Antigravity 会话' ? existing.title : '') ||
        cachedMeta?.title ||
        'Antigravity 会话'
      const modelMatch = parsed.model
        ? /^(.*?)-(low|medium|high|xhigh|max)$/i.exec(parsed.model)
        : null
      const baseModelHint = modelMatch ? modelMatch[1] : (parsed.model || '')
      const effortHint = modelMatch ? modelMatch[2].toLowerCase() : ''
      const config = this._getFastCachedConfig(targetId, nativeSessionId, baseModelHint, effortHint)

      const prev = existing || {
        cwd: effectiveCwd,
        title: effectiveTitle,
        commands: [],
        config: null,
        turns: [],
      }
      prev.cwd = effectiveCwd
      prev.title = effectiveTitle
      // Do not retain bulky turn arrays inside provider RAM; AgentHub owns the bounded RAM/SSD cache.
      prev.turns = []
      prev.loadedAt = Date.now()
      prev.loadedSource = 'remote-transcript'
      this.sessions.set(sKey, prev)

      if (!prev.activeTurnId) {
        const unanswered = findUnansweredAskQuestion(parsed.turns || [])
        if (unanswered) {
          this._registerPendingAskQuestion(targetId, nativeSessionId, unanswered)
        } else {
          this._clearPendingQuestionsForSession(targetId, nativeSessionId, { reason: 'answered_externally' })
        }
      }

      return {
        nativeSessionId,
        title: effectiveTitle,
        cwd: effectiveCwd,
        updatedAt: cachedMeta?.updatedAt || new Date().toISOString(),
        status: prev.activeTurnId ? 'running' : 'idle',
        model: config.current.model || baseModelHint || null,
        effort: config.current.effort,
        mode: config.current.mode,
        usage: parsed.usage || null,
        turns: parsed.turns,
        config,
        commands: prev.commands || [],
      }
    } catch {
      return null
    }
  }

  async loadSession(nativeSessionId, { targetId = 'local', cwd = '', forceAcp = false, preferCache = false } = {}) {
    const sKey = this._sKey(targetId, nativeSessionId)
    const existing = this.sessions.get(sKey)
    let cachedMeta = this.sessionMetaCache.get(sKey)

    // Never issue ACP `session/load` (which sets `replayCollector` and swallows live chunks)
    // while a turn is actively running in memory on this session.
    if (!forceAcp && existing?.activeTurnId) {
      const config = existing.config || this._getFastCachedConfig(targetId, nativeSessionId)
      return {
        nativeSessionId,
        title: existing.title || cachedMeta?.title || 'Antigravity 会话',
        cwd: cwd || existing.cwd || cachedMeta?.cwd || '',
        updatedAt: cachedMeta?.updatedAt || new Date().toISOString(),
        status: 'running',
        model: config.current.model,
        effort: config.current.effort,
        mode: config.current.mode,
        turns: Array.isArray(existing.turns) ? existing.turns : [],
        config,
        commands: existing.commands || [],
      }
    }

    // Fast path 1: Read local Antigravity transcript.jsonl directly (~5-20ms, zero process spawn / replay)
    if (!forceAcp && !existing?.activeTurnId && this._canUseLocalSessionDbFastPath(targetId)) {
      const fast = await this._readLocalSessionFast(nativeSessionId, { cwd })
      if (fast) return fast
    }

    // Fast path 1b: For remote SSH sessions, fetch gzipped transcript.jsonl over multiplexed SSH (~150-350ms
    // instead of 3-15s cold `agy acp` startup + JSON-RPC chunk-by-chunk replay)
    if (!forceAcp && !existing?.activeTurnId && targetId !== 'local') {
      const remoteFast = await this._readRemoteSessionFast(targetId, nativeSessionId, { cwd })
      if (remoteFast) return remoteFast
    }

    // Fast path 2: If ACP already created or loaded this session and metadata hasn't advanced, return cached state immediately
    if (
      preferCache &&
      !forceAcp &&
      existing &&
      !existing.activeTurnId &&
      Array.isArray(existing.turns) &&
      (existing.turns.length > 0 || existing.loadedSource === 'acp') &&
      existing.loadedAt &&
      this._hasReadyConnection(targetId) &&
      this.connections.get(targetId)?.loadedSessions?.has(nativeSessionId)
    ) {
      const metaTs = cachedMeta?.updatedAt ? Date.parse(cachedMeta.updatedAt) : 0
      if (!metaTs || existing.loadedAt >= metaTs) {
        const config = existing.config || this._getFastCachedConfig(targetId, nativeSessionId)
        return {
          nativeSessionId,
          title: existing.title || cachedMeta?.title || 'Antigravity 会话',
          cwd: cwd || existing.cwd || cachedMeta?.cwd || '',
          updatedAt: cachedMeta?.updatedAt || new Date(existing.loadedAt).toISOString(),
          status: 'idle',
          model: config.current.model,
          effort: config.current.effort,
          mode: config.current.mode,
          turns: existing.turns,
          config,
          commands: existing.commands || [],
        }
      }
    }

    const conn = await this._ensureConnection(targetId)

    // Look up authoritative title & cwd from session/list ONLY if caller did not provide cwd and we have no cached metadata
    if (!cachedMeta && !cwd && (!existing?.cwd || !existing?.title || existing.title === 'Antigravity 会话')) {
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
      if (isAcpAuthError(err)) {
        prev.replayCollector = null
        this._handleAcpRpcError(targetId, conn, err)
      }
      // Fallback to session/resume if session/load is unavailable or already active
      try {
        loadRes = await conn.rpc.request(
          'session/resume',
          { sessionId: nativeSessionId, cwd: effectiveCwd, mcpServers },
          { timeoutMs: 15_000 },
        )
      } catch {
        prev.replayCollector = null
        this._handleAcpRpcError(targetId, conn, err)
      }
    } finally {
      prev.replayCollector = null
    }

    conn.authVerified = true
    this.targetAuthErrors.delete(targetId)
    if (loadRes?._meta?.antigravity?.tier) {
      this.cachedTiers.set(targetId, loadRes._meta.antigravity.tier)
    }
    conn.loadedSessions?.add(nativeSessionId)
    if (loadRes?.configOptions || loadRes?.models || loadRes?.modes) {
      prev.config = {
        ...parseAcpConfigOptions(loadRes.configOptions, loadRes.models, loadRes.modes, this.cachedFallbackModels),
        syncContract: this.syncContract,
      }
    }
    if (collector.turns.length && !prev.activeTurnId) {
      const normalizedTurns = collector.turns.map(normalizeTurn)
      // `agy acp` `session/load` omits `@[Quote]` text blocks from `user_message_chunk` replay;
      // hydrate them cleanly from the local transcript when available.
      if (this._canUseLocalSessionDbFastPath(targetId)) {
        try {
          const localTranscript = await this._parseLocalTranscriptFile(nativeSessionId)
          if (localTranscript?.parsed?.turns?.length) {
            hydrateAcpTurnsWithTranscriptQuotes(normalizedTurns, localTranscript.parsed.turns)
          }
        } catch {
          // Non-fatal: keep ACP replay turns as-is
        }
      }
      prev.turns = normalizedTurns
      // Bound in-memory ACP turn retention to at most 3 idle sessions so provider RAM stays tiny.
      const idleWithTurns = []
      for (const [k, st] of this.sessions.entries()) {
        if (k !== sKey && !st?.activeTurnId && Array.isArray(st?.turns) && st.turns.length > 0) {
          idleWithTurns.push([k, st])
        }
      }
      if (idleWithTurns.length >= 3) {
        idleWithTurns.sort((a, b) => (a[1].loadedAt || 0) - (b[1].loadedAt || 0))
        for (const [, st] of idleWithTurns.slice(0, idleWithTurns.length - 2)) {
          st.turns = []
        }
      }
    }
    prev.loadedAt = Date.now()
    prev.loadedSource = 'acp'

    if (!prev.activeTurnId) {
      const unanswered = findUnansweredAskQuestion(prev.turns || [])
      if (unanswered) {
        this._registerPendingAskQuestion(targetId, nativeSessionId, unanswered)
      } else {
        this._clearPendingQuestionsForSession(targetId, nativeSessionId, { reason: 'answered_externally' })
      }
    }

    const config = prev.config || (await this.getConfig(targetId, nativeSessionId))
    return {
      nativeSessionId,
      title: prev.title || 'Antigravity 会话',
      cwd: effectiveCwd,
      updatedAt: cachedMeta?.updatedAt || new Date().toISOString(),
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
    return this.loadSession(newId, { targetId, cwd, forceAcp: true })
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
      state = await this._ensureAcpSessionAttached(nativeSessionId, { targetId, cwd: opts.cwd || '' })
    }

    // Apply per-prompt config overrides only when live ACP session actually differs (avoids redundant RPCs while syncing after restarts)
    const liveCur = state?.config?.current || {}
    const hasLiveAcpConfig = Array.isArray(state?.config?.rawConfigOptions) && state.config.rawConfigOptions.length > 0
    const nativeProfileMode = opts.permissionProfile
      ? toNativePermission('antigravity', opts.permissionProfile).mode
      : ''
    const effectiveTargetMode = opts.mode || nativeProfileMode
    const needModelSync = Boolean(opts.model && (!hasLiveAcpConfig || liveCur.model !== opts.model))
    const needEffortSync = Boolean(opts.effort && (!hasLiveAcpConfig || liveCur.effort !== opts.effort))
    const needModeSync = Boolean(effectiveTargetMode && (!hasLiveAcpConfig || liveCur.mode !== effectiveTargetMode))
    if (opts.permissionProfile && state) {
      state.permissionProfile = opts.permissionProfile
    }
    if (needModelSync || needEffortSync || needModeSync) {
      await this.updateConfig(
        {
          ...(needModelSync ? { model: opts.model } : {}),
          ...(needEffortSync ? { effort: opts.effort } : {}),
          ...(opts.permissionProfile ? { permissionProfile: opts.permissionProfile } : {}),
          ...(needModeSync ? { mode: effectiveTargetMode } : {}),
        },
        targetId,
        nativeSessionId,
      ).catch(() => {})
    }

    const turnId = `agy-turn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    this._clearPendingQuestionsForSession(targetId, nativeSessionId, {
      reason: 'superseded_by_prompt',
      rememberDismissed: true,
    })
    state.activeTurnId = turnId
    state.replayCollector = null
    state.activeMsgItemId = null
    state.activeThoughtItemId = null
    state.pendingAskQuestion = null
    state.toolCalls?.clear()

    const promptBlocks = await this._buildAcpPrompt(input)
    const startedAt = Date.now()

    const userQuotes = normalizeQuoteList(input.quotes)
    const cleanRefs = Array.isArray(input.references) ? input.references : []
    const refPrefix = cleanRefs
      .map((r) => `@${typeof r === 'string' ? r : r?.path || r?.name || ''}`)
      .filter((s) => s.length > 1)
      .join(' ')
    const rawVisibleText = String(input.displayText ?? input.text ?? '')
    const userVisibleText =
      rawVisibleText || !refPrefix ? rawVisibleText : refPrefix
    this.hostApi?.emitSessionEvent(targetId, nativeSessionId, {
      type: 'turn.started',
      turnId,
      initialItems: [
        {
          id: `${turnId}-user`,
          type: 'user_message',
          text: userVisibleText,
          attachments: input.attachments || [],
          ...(userQuotes.length > 0 ? { quotes: userQuotes } : {}),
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
        state.toolCalls?.clear()
        const stopReason = res?.stopReason || 'end_turn'
        const status = stopReason === 'cancelled' ? 'interrupted' : 'completed'
        const u = res?.usage || null
        const pendingAsk = state.pendingAskQuestion
        state.pendingAskQuestion = null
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
        if (status === 'completed' && pendingAsk?.questions?.length) {
          this._registerPendingAskQuestion(targetId, nativeSessionId, pendingAsk)
        }
      })
      .catch((err) => {
        this._touchConnection(targetId)
        state.activeTurnId = null
        state.activeMsgItemId = null
        state.activeThoughtItemId = null
        state.pendingAskQuestion = null
        state.toolCalls?.clear()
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
    for (const [reqId, pending] of [...this.pendingPermissions.entries()]) {
      if (pending.targetId === targetId && pending.sessionId === nativeSessionId) {
        this.pendingPermissions.delete(reqId)
        this.hostApi?.resolvePendingRequest(reqId, { optionId: 'cancel', reason: 'interrupted' })
        try {
          pending.resolve({ outcome: { outcome: 'cancelled' } })
        } catch {}
      }
    }
    const conn = await this._ensureConnection(targetId)
    conn.rpc.notify('session/cancel', { sessionId: nativeSessionId })
  }

  getDiagnostics() {
    const conns = {}
    for (const [tid, c] of this.connections.entries()) {
      conns[tid] = {
        ready: Boolean(c.ready),
        binary: c.binaryUsed || '',
        appDataDir: c.appDataDir || 'antigravity-cli',
        remoteAppDataMeta: c.remoteAppDataMeta || null,
        authError: this.targetAuthErrors.get(tid) || null,
        pid: c.proc?.transportInfo?.pid || null,
        agentInfo: c.initResult?.agentInfo || null,
        stderrTail: c.rpc?.stderrLines?.slice(-15) || [],
      }
    }
    return {
      resolvedLocalBinary: this.resolvedLocalBinary,
      localVersion: this.localVersion,
      tier: this.cachedTiers.get('local') || null,
      tiers: Object.fromEntries(this.cachedTiers.entries()),
      connections: conns,
      pendingPermissions: this.pendingPermissions.size,
      pendingQuestions: this.pendingQuestions.size,
    }
  }
}

export function apply(ctx, config = {}) {
  const provider = new AntigravityProvider(config)
  ctx.effect(() => ctx.agentHub.registerProvider(provider))
}
