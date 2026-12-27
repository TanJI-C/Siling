/**
 * Cordis Plugin: `unified-agent-codex`
 *
 * Native Codex CLI runtime plugin speaking the official `codex app-server`
 * JSON-RPC 2.0 protocol over stdio (local or SSH) or WebSocket (`ws://`/`wss://`).
 * Preserves native ~/.codex authentication, subscription plan, rate limits,
 * model catalog, reasoning efforts, historical threads, and interactive approvals.
 */

import { execFile } from 'node:child_process'
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { constants as fsConstants, createReadStream, existsSync, watch as fsWatch } from 'node:fs'
import { createInterface } from 'node:readline'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import {
  cleanSessionSnippet,
  normalizeQuotaBucket,
  normalizeTurn,
  stripInjectedPromptEnvelopes,
} from '../../agent-hub/contract.mjs'
import { buildSshControlArgs, enrichedEnv, JsonRpcClient, spawnStdioProcess } from '../../agent-hub/jsonrpc.mjs'
import {
  applyUnifiedPermissionToConfig,
  inferUnifiedPermissionProfile,
  resolveUnifiedPermissionPatch,
  toNativePermission,
} from '../../agent-hub/permissions.mjs'

const execFileAsync = promisify(execFile)

export const name = 'unified-agent-codex'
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

/**
 * Locate the newest native `codex` binary installed on the local machine.
 */
export async function discoverCodexBinary(overridePath = '') {
  if (overridePath && (await isExecutable(overridePath))) return overridePath

  // 1. Check PATH first
  try {
    const { stdout } = await execFileAsync('which', ['codex'], { env: enrichedEnv(), timeout: 3000 })
    const found = stdout.trim().split(/\r?\n/)[0]
    if (found && (await isExecutable(found))) return found
  } catch {
    // Continue searching standard official installation locations
  }

  // 2. Check VS Code official OpenAI ChatGPT / Codex extension binaries (pick newest version)
  const extDir = join(homedir(), '.vscode', 'extensions')
  try {
    const entries = await readdir(extDir)
    const codexDirs = entries
      .filter((e) => e.startsWith('openai.chatgpt-'))
      .sort()
      .reverse()
    const archCandidates = process.arch === 'arm64' ? ['macos-aarch64', 'linux-aarch64'] : ['macos-x86_64', 'linux-x86_64']
    for (const dir of codexDirs) {
      for (const arch of archCandidates) {
        const candidate = join(extDir, dir, 'bin', arch, 'codex')
        if (await isExecutable(candidate)) return candidate
      }
    }
  } catch {
    // Ignore if ~/.vscode/extensions does not exist
  }

  // 3. Check macOS ChatGPT desktop app bundled codex-cli
  const macAppBin = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
  if (await isExecutable(macAppBin)) return macAppBin

  return ''
}

/**
 * Build official `codex app-server -c mcp_servers.<name>.*=...` TOML override args
 * so local UAW sessions auto-mount `uaw-bridge` MCP without mutating `~/.codex/config.toml`.
 */
export function buildCodexMcpArgs(spec) {
  if (!spec || typeof spec !== 'object') return []
  const serverName = String(spec.name || '').trim()
  const command = String(spec.command || '').trim()
  const serverArgs = Array.isArray(spec.args) ? spec.args.map((a) => String(a)) : null
  if (!serverName || !command || !serverArgs) return []
  const tomlKey = (k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k))
  const serverKey = tomlKey(serverName)
  const out = [
    '-c',
    `mcp_servers.${serverKey}.command=${JSON.stringify(command)}`,
    '-c',
    `mcp_servers.${serverKey}.args=[${serverArgs.map((a) => JSON.stringify(a)).join(',')}]`,
  ]
  if (spec.env && typeof spec.env === 'object') {
    for (const [k, v] of Object.entries(spec.env)) {
      if (!k || v === undefined || v === null) continue
      out.push('-c', `mcp_servers.${serverKey}.env.${tomlKey(String(k))}=${JSON.stringify(String(v))}`)
    }
  }
  return out
}

function isoFromUnix(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null
  const ms = ts > 1e12 ? ts : ts * 1000
  return new Date(ms).toISOString()
}

function countDiffLines(diffText = '') {
  let additions = 0
  let deletions = 0
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
}

/**
 * Convert a native Codex `ThreadItem` into a UAW normalized timeline item.
 */
export function normalizeCodexItem(item) {
  if (!item || typeof item !== 'object') return null
  const id = String(item.id || `item-${Math.random().toString(36).slice(2, 9)}`)
  switch (item.type) {
    case 'userMessage': {
      const blocks = Array.isArray(item.content) ? item.content : []
      const textParts = []
      const attachments = []
      for (const b of blocks) {
        if (b?.type === 'text' && typeof b.text === 'string') textParts.push(b.text)
        else if (b?.type === 'localImage' && b.path) {
          attachments.push({ kind: 'image', isImage: true, path: b.path, name: b.path.split(/[\\/]/).pop() || 'image' })
        } else if (b?.type === 'image' && b.url) {
          const isDataUri = String(b.url).startsWith('data:image/')
          attachments.push({
            kind: 'image',
            isImage: true,
            name: b.name || 'image',
            ...(isDataUri ? { dataUrl: b.url } : { url: b.url }),
          })
        } else if (b?.type === 'mention' && b.path) {
          attachments.push({ kind: 'file', path: b.path, name: b.name || b.path })
        }
      }
      return {
        id,
        type: 'user_message',
        text: textParts.join('\n'),
        attachments,
      }
    }
    case 'agentMessage': {
      let text = typeof item.text === 'string' ? item.text : ''
      if (!text && Array.isArray(item.content)) {
        text = item.content
          .map((c) => (typeof c?.text === 'string' ? c.text : ''))
          .filter(Boolean)
          .join('\n')
      }
      return {
        id,
        type: 'assistant_message',
        text,
        phase: item.phase || null,
        streaming: false,
      }
    }
    case 'reasoning': {
      const summary = Array.isArray(item.summary) ? item.summary.join('\n') : String(item.summary || '')
      const content = Array.isArray(item.content) ? item.content.join('\n') : String(item.content || '')
      return {
        id,
        type: 'reasoning',
        summary,
        text: content,
        streaming: false,
      }
    }
    case 'commandExecution':
      return {
        id,
        type: 'command_execution',
        command: String(item.command || ''),
        cwd: item.cwd || '',
        status: normalizeStatus(item.status),
        exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
        output: String(item.aggregatedOutput || ''),
        durationMs: typeof item.durationMs === 'number' ? item.durationMs : null,
      }
    case 'fileChange': {
      const changes = Array.isArray(item.changes)
        ? item.changes.map((c) => {
            const diff = String(c.diff || '')
            const stats = countDiffLines(diff)
            return {
              path: String(c.path || ''),
              kind: typeof c.kind === 'string' ? c.kind : c.kind?.type || 'modify',
              diff,
              additions: stats.additions,
              deletions: stats.deletions,
            }
          })
        : []
      return {
        id,
        type: 'file_change',
        status: normalizeStatus(item.status),
        changes,
      }
    }
    case 'mcpToolCall':
      return {
        id,
        type: 'tool_call',
        server: item.server || 'mcp',
        name: item.tool || 'mcp_tool',
        title: item.server ? `${item.server} · ${item.tool}` : item.tool || 'MCP Tool',
        status: normalizeStatus(item.status),
        arguments: item.arguments ?? null,
        output: extractMcpOutput(item.result),
        error: item.error ? (typeof item.error === 'string' ? item.error : JSON.stringify(item.error)) : null,
        durationMs: typeof item.durationMs === 'number' ? item.durationMs : null,
      }
    case 'dynamicToolCall':
      return {
        id,
        type: 'tool_call',
        server: item.namespace || 'tool',
        name: item.tool || 'tool',
        title: item.tool || 'Tool',
        status: item.status ? normalizeStatus(item.status) : item.success === false ? 'failed' : 'completed',
        arguments: item.arguments ?? null,
        output: Array.isArray(item.contentItems)
          ? item.contentItems.map((c) => c.text || JSON.stringify(c)).join('\n')
          : '',
        durationMs: typeof item.durationMs === 'number' ? item.durationMs : null,
      }
    case 'webSearch':
      return {
        id,
        type: 'web_search',
        query: String(item.query || ''),
        action: item.action || null,
        status: 'completed',
        results: Array.isArray(item.results) ? item.results : null,
      }
    case 'plan':
      return {
        id,
        type: 'plan',
        text: String(item.text || ''),
      }
    case 'imageView':
      return {
        id,
        type: 'image_output',
        path: item.path || '',
        caption: item.path ? `查看图片: ${item.path}` : '查看图片',
      }
    case 'imageGeneration':
      return {
        id,
        type: 'image_output',
        path: item.savedPath || '',
        prompt: item.revisedPrompt || '',
        caption: item.revisedPrompt || item.savedPath || '生成图片',
      }
    case 'contextCompaction':
      return {
        id,
        type: 'system_notice',
        level: 'info',
        title: '上下文已自动压缩',
        text: 'Codex 运行时已对该线程执行上下文压缩以释放窗口空间。',
      }
    default:
      return null
  }
}

function normalizeStatus(raw) {
  const s = String(raw || '').toLowerCase()
  if (s === 'inprogress' || s === 'in_progress' || s === 'running' || s === 'pending') return 'running'
  if (s === 'failed' || s === 'error' || s === 'declined') return 'failed'
  if (s === 'interrupted' || s === 'cancelled' || s === 'canceled') return 'interrupted'
  return 'completed'
}

function extractMcpOutput(result) {
  if (!result) return ''
  if (typeof result === 'string') return result
  if (Array.isArray(result.content)) {
    return result.content
      .map((c) => (typeof c?.text === 'string' ? c.text : JSON.stringify(c)))
      .join('\n')
  }
  return JSON.stringify(result, null, 2)
}

function stripFileUri(raw) {
  const s = String(raw || '')
  if (!s) return ''
  if (s.startsWith('file://')) {
    try {
      return fileURLToPath(s)
    } catch {
      return s.replace(/^file:\/\//, '')
    }
  }
  return s
}

function durationMsFromRollout(dur) {
  if (typeof dur === 'number' && Number.isFinite(dur)) return dur
  if (dur && typeof dur === 'object') {
    const secs = Number(dur.secs || 0)
    const nanos = Number(dur.nanos || 0)
    if (Number.isFinite(secs) && Number.isFinite(nanos)) {
      return Math.round(secs * 1000 + nanos / 1e6)
    }
  }
  return null
}

function formatRolloutCommand(cmd) {
  if (typeof cmd === 'string') return cmd
  if (!Array.isArray(cmd) || !cmd.length) return ''
  if (cmd.length === 3 && /(?:^|\/)(?:ba|z|da|a)?sh$/i.test(String(cmd[0])) && /^-[a-z]*c$/i.test(String(cmd[1]))) {
    return String(cmd[2] || '')
  }
  return cmd.map((part) => String(part ?? '')).join(' ')
}

function normalizeCodexRolloutItem(item) {
  if (!item || typeof item !== 'object') return null
  const id = String(item.id || `item-${Math.random().toString(36).slice(2, 9)}`)
  switch (item.type) {
    case 'UserMessage':
    case 'userMessage': {
      const blocks = Array.isArray(item.content) ? item.content : []
      const textParts = []
      const attachments = []
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue
        const bt = String(b.type || '').toLowerCase()
        if (bt === 'text' && typeof b.text === 'string') textParts.push(b.text)
        else if ((bt === 'local_image' || bt === 'localimage') && b.path) {
          const p = stripFileUri(b.path)
          attachments.push({ kind: 'image', isImage: true, path: p, name: p.split(/[\\/]/).pop() || 'image' })
        } else if (bt === 'image' && b.url) {
          const isDataUri = String(b.url).startsWith('data:image/')
          attachments.push({
            kind: 'image',
            isImage: true,
            name: b.name || 'image',
            ...(isDataUri ? { dataUrl: b.url } : { url: b.url }),
          })
        } else if (bt === 'mention' && b.path) {
          const p = stripFileUri(b.path)
          attachments.push({ kind: 'file', path: p, name: b.name || p })
        }
      }
      return {
        id,
        type: 'user_message',
        text: textParts.join('\n'),
        attachments,
      }
    }
    case 'AgentMessage':
    case 'agentMessage': {
      let text = typeof item.text === 'string' ? item.text : ''
      if (!text && Array.isArray(item.content)) {
        text = item.content
          .map((c) => (typeof c?.text === 'string' ? c.text : ''))
          .filter(Boolean)
          .join('\n')
      }
      return {
        id,
        type: 'assistant_message',
        text,
        phase: item.phase || null,
        streaming: false,
      }
    }
    case 'Reasoning':
    case 'reasoning': {
      const rawSummary = item.summary_text ?? item.summary
      const rawContent = item.raw_content ?? item.content
      const summary = Array.isArray(rawSummary) ? rawSummary.join('\n') : String(rawSummary || '')
      const content = Array.isArray(rawContent) ? rawContent.join('\n') : String(rawContent || '')
      if (!summary && !content) return null
      return {
        id,
        type: 'reasoning',
        summary,
        text: content,
        streaming: false,
      }
    }
    case 'CommandExecution':
    case 'commandExecution':
      return {
        id,
        type: 'command_execution',
        command: formatRolloutCommand(item.command),
        cwd: stripFileUri(item.cwd),
        status: normalizeStatus(item.status),
        exitCode:
          typeof item.exit_code === 'number'
            ? item.exit_code
            : typeof item.exitCode === 'number'
              ? item.exitCode
              : null,
        output: String(item.aggregated_output ?? item.aggregatedOutput ?? ''),
        durationMs: durationMsFromRollout(item.duration ?? item.durationMs),
      }
    case 'FileChange':
    case 'fileChange': {
      let changes = []
      if (Array.isArray(item.changes)) {
        changes = item.changes.map((c) => {
          const diff = String(c.diff || c.unified_diff || '')
          const stats = countDiffLines(diff)
          return {
            path: stripFileUri(c.path || ''),
            kind: typeof c.kind === 'string' ? c.kind : c.kind?.type || c.type || 'modify',
            diff,
            additions: stats.additions,
            deletions: stats.deletions,
          }
        })
      } else if (item.changes && typeof item.changes === 'object') {
        changes = Object.entries(item.changes).map(([rawPath, c]) => {
          const kind = String(c?.type || 'modify')
          let diff = String(c?.unified_diff || c?.diff || '')
          if (!diff && kind === 'add' && typeof c?.content === 'string') {
            const lines = c.content.split(/\r?\n/)
            diff = lines.map((l) => `+${l}`).join('\n')
          }
          const stats = countDiffLines(diff)
          return {
            path: stripFileUri(rawPath),
            kind,
            diff,
            additions: stats.additions,
            deletions: stats.deletions,
          }
        })
      }
      return {
        id,
        type: 'file_change',
        status: normalizeStatus(item.status),
        changes,
      }
    }
    case 'McpToolCall':
    case 'mcpToolCall':
      return {
        id,
        type: 'tool_call',
        server: item.server || 'mcp',
        name: item.tool || 'mcp_tool',
        title: item.server ? `${item.server} · ${item.tool}` : item.tool || 'MCP Tool',
        status: normalizeStatus(item.status),
        arguments: item.arguments ?? null,
        output: extractMcpOutput(item.result),
        error: item.error ? (typeof item.error === 'string' ? item.error : JSON.stringify(item.error)) : null,
        durationMs: durationMsFromRollout(item.duration ?? item.durationMs),
      }
    case 'DynamicToolCall':
    case 'dynamicToolCall': {
      const contentItems = Array.isArray(item.content_items)
        ? item.content_items
        : Array.isArray(item.contentItems)
          ? item.contentItems
          : []
      return {
        id,
        type: 'tool_call',
        server: item.namespace || 'tool',
        name: item.tool || 'tool',
        title: item.tool || 'Tool',
        status: item.status ? normalizeStatus(item.status) : item.success === false ? 'failed' : 'completed',
        arguments: item.arguments ?? null,
        output: contentItems.map((c) => c?.text || JSON.stringify(c)).join('\n'),
        durationMs: durationMsFromRollout(item.duration ?? item.durationMs),
      }
    }
    case 'Extension':
      if (item.kind === 'web.search') {
        return {
          id,
          type: 'web_search',
          query: String(item.query || ''),
          action: item.action || null,
          status: 'completed',
          results: Array.isArray(item.results) ? item.results : null,
        }
      }
      return null
    case 'WebSearch':
    case 'webSearch':
      return {
        id,
        type: 'web_search',
        query: String(item.query || ''),
        action: item.action || null,
        status: 'completed',
        results: Array.isArray(item.results) ? item.results : null,
      }
    case 'Plan':
    case 'plan':
      return {
        id,
        type: 'plan',
        text: String(item.text || ''),
      }
    case 'ImageView':
    case 'imageView': {
      const p = stripFileUri(item.path || '')
      return {
        id,
        type: 'image_output',
        path: p,
        caption: p ? `查看图片: ${p}` : '查看图片',
      }
    }
    case 'ImageGeneration':
    case 'imageGeneration': {
      const savedPath = stripFileUri(item.saved_path || item.savedPath || '')
      const revisedPrompt = item.revised_prompt || item.revisedPrompt || ''
      return {
        id,
        type: 'image_output',
        path: savedPath,
        prompt: revisedPrompt,
        caption: revisedPrompt || savedPath || '生成图片',
      }
    }
    case 'ContextCompaction':
    case 'contextCompaction':
      return {
        id,
        type: 'system_notice',
        level: 'info',
        title: '上下文已自动压缩',
        text: 'Codex 运行时已对该线程执行上下文压缩以释放窗口空间。',
      }
    default:
      return null
  }
}

/**
 * Fast local parser for `~/.codex/sessions/.../rollout-*.jsonl` files.
 * Skips bulky `world_state`, `response_item`, and `encrypted_content` lines via
 * substring pre-filtering before `JSON.parse` so multi-megabyte rollouts load in a few ms.
 */
export function parseCodexRolloutJsonl(rawText = '') {
  const lines = String(rawText || '').split('\n')
  const turns = []
  const turnMap = new Map()
  let currentTurn = null
  const meta = { cwd: '', model: '', effort: '' }
  let latestUsage = null

  const ensureTurn = (turnId, startedAt = null) => {
    const id = String(turnId || `turn-${turns.length + 1}`)
    let turn = turnMap.get(id)
    if (!turn) {
      turn = {
        id,
        status: 'completed',
        startedAt: isoFromUnix(startedAt),
        completedAt: null,
        durationMs: null,
        error: null,
        items: [],
        _itemIds: new Set(),
      }
      turnMap.set(id, turn)
      turns.push(turn)
    }
    currentTurn = turn
    return turn
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line || line.length < 10) continue
    if (!line.includes('"event_msg"') && !line.includes('"turn_context"') && !line.includes('"session_meta"')) {
      continue
    }
    let obj
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!obj || typeof obj !== 'object') continue
    if (obj.type === 'session_meta') {
      if (obj.payload?.cwd) meta.cwd = stripFileUri(obj.payload.cwd)
      continue
    }
    if (obj.type === 'turn_context') {
      if (obj.payload?.model) meta.model = obj.payload.model
      if (obj.payload?.effort) meta.effort = obj.payload.effort
      if (obj.payload?.cwd) meta.cwd = stripFileUri(obj.payload.cwd)
      continue
    }
    if (obj.type !== 'event_msg' || !obj.payload) continue
    const p = obj.payload
    if (p.type === 'task_started') {
      ensureTurn(p.turn_id, p.started_at)
    } else if (p.type === 'item_completed' && p.item) {
      const turn = p.turn_id ? ensureTurn(p.turn_id) : currentTurn || ensureTurn(null)
      const normalized = normalizeCodexRolloutItem(p.item)
      if (normalized && !turn._itemIds.has(normalized.id)) {
        turn._itemIds.add(normalized.id)
        turn.items.push(normalized)
      }
    } else if (p.type === 'agent_message' && typeof p.message === 'string' && p.message.trim()) {
      const turn = p.turn_id ? ensureTurn(p.turn_id) : currentTurn || ensureTurn(null)
      const msgId = String(p.id || `${turn.id}-agent-msg-${i}`)
      if (!turn._itemIds.has(msgId)) {
        turn._itemIds.add(msgId)
        turn.items.push({
          id: msgId,
          type: 'assistant_message',
          text: p.message,
          phase: p.phase || null,
          streaming: false,
        })
      }
    } else if (p.type === 'task_complete') {
      const turn = p.turn_id ? turnMap.get(String(p.turn_id)) || currentTurn : currentTurn
      if (turn) {
        turn.status = 'completed'
        if (obj.timestamp) turn.completedAt = obj.timestamp
        const lastAgentMsg = typeof p.last_agent_message === 'string' ? p.last_agent_message : ''
        const trimmedLast = lastAgentMsg.trim()
        const hasFinalMatch =
          Boolean(trimmedLast) &&
          turn.items.some(
            (it) =>
              it.type === 'assistant_message' &&
              (it.phase === 'final_answer' || String(it.text || '').trim() === trimmedLast),
          )
        if (trimmedLast && !hasFinalMatch) {
          turn.items.push({
            id: `${turn.id}-final-msg`,
            type: 'assistant_message',
            text: lastAgentMsg,
            phase: 'final_answer',
            streaming: false,
          })
        }
      }
    } else if (p.type === 'turn_aborted') {
      const turn = p.turn_id ? turnMap.get(String(p.turn_id)) || currentTurn : currentTurn
      if (turn) turn.status = 'interrupted'
    } else if (p.type === 'token_count' && p.info?.total_token_usage) {
      const u = p.info.total_token_usage
      latestUsage = {
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        cachedInputTokens: u.cached_input_tokens ?? 0,
        reasoningTokens: u.reasoning_output_tokens ?? 0,
        totalTokens: u.total_tokens ?? 0,
      }
    }
  }

  const normalizedTurns = turns
    .filter((t) => t.items.length > 0)
    .map((t) =>
      normalizeTurn({
        id: t.id,
        status: t.status,
        startedAt: t.startedAt,
        completedAt: t.completedAt,
        durationMs: t.durationMs,
        error: t.error,
        items: t.items,
      }),
    )

  return { turns: normalizedTurns, meta, usage: latestUsage }
}

function normalizeCodexTurn(turn) {
  const items = Array.isArray(turn?.items)
    ? turn.items.map(normalizeCodexItem).filter(Boolean)
    : []
  return normalizeTurn({
    id: turn?.id,
    status: normalizeStatus(turn?.status),
    startedAt: isoFromUnix(turn?.startedAt),
    completedAt: isoFromUnix(turn?.completedAt),
    durationMs: typeof turn?.durationMs === 'number' ? turn.durationMs : null,
    error: turn?.error?.message || (typeof turn?.error === 'string' ? turn.error : null),
    items,
  })
}

function normalizeCodexRateLimits(res) {
  const primaryLimits = res?.rateLimitsByLimitId && Object.keys(res.rateLimitsByLimitId).length
    ? Object.values(res.rateLimitsByLimitId)
    : res?.rateLimits
      ? [res.rateLimits]
      : []

  const buckets = []
  for (const rl of primaryLimits) {
    const groupName = rl.limitName || (rl.limitId === 'codex' ? 'Codex 配额' : rl.limitId || 'Codex')
    if (rl.primary) {
      const mins = rl.primary.windowDurationMins
      const windowLabel =
        mins >= 1440 ? `${Math.round(mins / 1440)}d 窗口` : mins >= 60 ? `${Math.round(mins / 60)}h 窗口` : `${mins || '?'}m 窗口`
      buckets.push(
        normalizeQuotaBucket({
          id: `${rl.limitId || 'codex'}-primary`,
          group: groupName,
          name: `主窗口 (${windowLabel})`,
          window: windowLabel,
          usedPercent: rl.primary.usedPercent,
          resetsAt: isoFromUnix(rl.primary.resetsAt),
        }),
      )
    }
    if (rl.secondary) {
      const mins = rl.secondary.windowDurationMins
      const windowLabel =
        mins >= 1440 ? `${Math.round(mins / 1440)}d 窗口` : mins >= 60 ? `${Math.round(mins / 60)}h 窗口` : `${mins || '?'}m 窗口`
      buckets.push(
        normalizeQuotaBucket({
          id: `${rl.limitId || 'codex'}-secondary`,
          group: groupName,
          name: `次窗口 (${windowLabel})`,
          window: windowLabel,
          usedPercent: rl.secondary.usedPercent,
          resetsAt: isoFromUnix(rl.secondary.resetsAt),
        }),
      )
    }
  }

  return {
    source: 'codex:account/rateLimits/read',
    planType: res?.rateLimits?.planType || null,
    ordinaryUsageAllowed: res?.ordinaryUsageAllowed !== false,
    credits: res?.rateLimits?.credits || null,
    buckets,
    updatedAt: new Date().toISOString(),
  }
}

export class CodexProvider {
  constructor(config = {}) {
    this.id = 'codex'
    this.name = 'Codex CLI'
    this.shortName = 'Codex'
    this.badge = 'CDX'
    this.accent = '#10a37f'
    this.description = 'OpenAI 原生 Codex CLI (app-server JSON-RPC 2.0)，保留 ChatGPT/Codex 账号、订阅额度、历史线程与交互审批。'
    this.protocol = 'codex-app-server/jsonrpc-2.0'
    this.binaryOverride = config.binary || process.env.UAW_CODEX_BIN || ''
    this.hostApi = null

    this.capabilities = {
      sessionList: true,
      sessionResume: true,
      sessionFork: true,
      sessionForkAtTurn: true,
      turnRevert: true,
      sessionRename: 'native',
      sessionArchive: 'native',
      sessionCompact: true,
      streaming: true,
      interrupt: true,
      steerWhileRunning: true,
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
      sandboxSelection: true,
      quotaTracking: true,
      accountStatus: true,
      slashCommands: false,
      remoteSsh: true,
      remoteWs: true,
    }

    this.syncContract = [
      { field: 'account', label: '账号与订阅计划', mode: 'read_only', source: 'account/read' },
      { field: 'quota', label: '订阅额度与重置窗口', mode: 'live_read', source: 'account/rateLimits/read + updated' },
      { field: 'model', label: '模型选择', mode: 'bidirectional', source: 'model/list + config/value/write + turn/start' },
      { field: 'effort', label: 'Reasoning Effort', mode: 'bidirectional', source: 'config/read + turn/start' },
      { field: 'approvalPolicy', label: '权限审批策略', mode: 'bidirectional', source: 'config/read + thread/start' },
      { field: 'sandbox', label: '沙箱模式', mode: 'bidirectional', source: 'config/read + thread/start' },
      { field: 'sessions', label: '原生历史会话', mode: 'bidirectional', source: 'thread/list + thread/read + thread/resume + thread/fork + thread/revert' },
    ]

    /** @type {Map<string, object>} targetId -> connection state */
    this.connections = new Map()
    /** @type {Map<string, Promise<object>>} targetId -> in-flight connection promise (prevents duplicate spawns) */
    this._connecting = new Map()
    /** @type {Map<string, Promise<void>>} `${targetId}:${threadId}` -> in-flight thread/resume promise */
    this._resumingThreads = new Map()
    /** @type {Map<string, { targetId: string, threadId: string, resolve: Function, reject: Function, kind: string, rawMethod: string }>} */
    this.pendingServerRequests = new Map()
    /** @type {Map<string, object>} `${targetId}:${threadId}` -> active turn & session override state */
    this.threadState = new Map()
    this.resolvedLocalBinary = ''
    this.localVersion = ''
    this._lastQuota = new Map()
    const envIdle = Number(process.env.UAW_AGENT_IDLE_TIMEOUT_MS)
    this.idleTimeoutMs =
      typeof config.idleTimeoutMs === 'number'
        ? Math.max(0, config.idleTimeoutMs)
        : Number.isFinite(envIdle) && envIdle >= 0
          ? envIdle
          : 120_000
    // Keep remote SSH tunnels warm longer (15 min) because local RAM overhead is negligible
    // while SSH reconnect + remote cold-boot costs 2-6s per session click.
    this.remoteIdleTimeoutMs =
      typeof config.idleTimeoutMs === 'number'
        ? this.idleTimeoutMs
        : Math.max(this.idleTimeoutMs, 15 * 60_000)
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
    for (const [tKey, st] of this.threadState.entries()) {
      if (tKey.startsWith(`${targetId}:`) && st?.activeTurnId) return true
    }
    for (const req of this.pendingServerRequests.values()) {
      if (req.targetId === targetId) return true
    }
    return false
  }

  _sweepIdleConnections() {
    if (this.idleTimeoutMs <= 0) return
    const now = Date.now()
    for (const [targetId, conn] of [...this.connections.entries()]) {
      if (!conn || !conn.ready || conn.target?.kind === 'ws') continue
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
        this.hostApi?.logDiagnostic('info', `[${targetId}] Hibernated idle codex app-server after ${Math.round(idleFor / 1000)}s`)
      }
    }
    if (this.connections.size === 0 && this._idleSweepTimer) {
      clearInterval(this._idleSweepTimer)
      this._idleSweepTimer = null
    }
  }

  _canUseLocalDiskFastPath(targetId) {
    if (targetId !== 'local' || this.binaryOverride || this._hasReadyConnection(targetId)) return false
    const target = this.hostApi?.getTarget?.(targetId)
    return !target || target.kind === 'local'
  }

  _canUseLocalSessionDbFastPath(targetId) {
    if (targetId !== 'local' || this.binaryOverride) return false
    const target = this.hostApi?.getTarget?.(targetId)
    return !target || target.kind === 'local'
  }

  _codexHomeDir() {
    return process.env.CODEX_HOME || join(homedir(), '.codex')
  }

  watchSessions(onChange) {
    if (typeof onChange !== 'function' || this.binaryOverride) return () => {}
    const codexHome = this._codexHomeDir()
    if (!existsSync(codexHome)) return () => {}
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
      watcher = fsWatch(codexHome, { persistent: false }, (_eventType, filename) => {
        if (closed) return
        const name = filename ? String(filename) : ''
        if (name && !/^(state_5\.sqlite(-wal|-journal)?|session_index\.jsonl)$/.test(name)) return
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
      this.resolvedLocalBinary = await discoverCodexBinary(this.binaryOverride)
    }
    if (!this.resolvedLocalBinary) return null
    const codexHome = this._codexHomeDir()
    const authPath = join(codexHome, 'auth.json')
    if (!existsSync(authPath)) return null
    try {
      const raw = JSON.parse(await readFile(authPath, 'utf8'))
      let email = ''
      let planType = ''
      let userId = ''
      const idToken = raw?.tokens?.id_token || raw?.tokens?.access_token
      if (typeof idToken === 'string' && idToken.includes('.')) {
        try {
          const payload = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'))
          email = payload?.email || ''
          const authClaim = payload?.['https://api.openai.com/auth'] || {}
          planType = authClaim?.chatgpt_plan_type || ''
          userId = authClaim?.chatgpt_user_id || payload?.sub || ''
        } catch {
          // Ignore JWT decode issues
        }
      }
      const authenticated = Boolean(raw?.tokens?.access_token || raw?.tokens?.id_token || raw?.OPENAI_API_KEY)
      const authMode = String(raw?.auth_mode || (raw?.OPENAI_API_KEY ? 'apikey' : 'chatgpt'))
      return {
        state: authenticated ? 'ready' : 'auth_required',
        available: true,
        authenticated,
        version: this.localVersion || 'codex app-server',
        binary: this.resolvedLocalBinary,
        codexHome,
        account: authenticated
          ? {
              type: authMode,
              email,
              planType,
              workspaceName: '',
              userId,
            }
          : null,
        transport: 'local',
        pid: null,
        hibernated: true,
      }
    } catch {
      return null
    }
  }

  async _readLocalConfigFast(nativeSessionId = null) {
    const codexHome = this._codexHomeDir()
    const modelsPath = join(codexHome, 'models_cache.json')
    if (!existsSync(modelsPath)) return null
    try {
      const cache = JSON.parse(await readFile(modelsPath, 'utf8'))
      const rawModels = Array.isArray(cache?.models) ? cache.models : []
      const models = rawModels
        .filter((m) => m && m.visibility !== 'hide' && m.visibility !== 'hidden')
        .map((m) => ({
          id: m.slug || m.model || m.id,
          name: m.display_name || m.displayName || m.slug || m.id,
          description: m.description || '',
          defaultEffort: m.default_reasoning_level || m.defaultReasoningEffort || 'medium',
          supportedEfforts: (m.supported_reasoning_levels || m.supportedReasoningEfforts || []).map((e) => ({
            id: typeof e === 'string' ? e : e.effort || e.reasoningEffort || e.id,
            label: typeof e === 'string' ? e : e.effort || e.reasoningEffort || e.id,
            description: typeof e === 'object' ? e.description || '' : '',
          })),
          modalities: m.input_modalities || m.inputModalities || ['text'],
        }))
        .filter((m) => m.id)
      if (!models.length) return null

      let cfgModel = ''
      let cfgEffort = ''
      let cfgApproval = ''
      let cfgSandbox = ''
      const cfgPath = join(codexHome, 'config.toml')
      if (existsSync(cfgPath)) {
        const toml = await readFile(cfgPath, 'utf8')
        const pick = (key) => {
          const m = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm').exec(toml)
          return m ? m[1] : ''
        }
        cfgModel = pick('model')
        cfgEffort = pick('model_reasoning_effort')
        cfgApproval = pick('approval_policy')
        cfgSandbox = pick('sandbox_mode')
      }

      const override = nativeSessionId ? this.threadState.get(this._threadKey('local', nativeSessionId)) : null
      const currentModel = override?.model || cfgModel || models[0]?.id || ''
      const matchedModel = models.find((m) => m.id === currentModel) || models[0]
      const efforts = matchedModel?.supportedEfforts?.length
        ? matchedModel.supportedEfforts
        : [
            { id: 'low', label: 'low' },
            { id: 'medium', label: 'medium' },
            { id: 'high', label: 'high' },
            { id: 'xhigh', label: 'xhigh' },
          ]

      const nativeMode = override?.approvalPolicy || cfgApproval || 'on-request'
      const nativeSandbox = override?.sandbox || cfgSandbox || 'workspace-write'
      const resolvedProfile =
        override?.permissionProfile ||
        inferUnifiedPermissionProfile('codex', { current: { mode: nativeMode, sandbox: nativeSandbox } }, 'default')

      return applyUnifiedPermissionToConfig(
        'codex',
        {
          source: 'codex:local-cache',
          current: {
            model: currentModel,
            effort: override?.effort || cfgEffort || matchedModel?.defaultEffort || 'medium',
            mode: nativeMode,
            sandbox: nativeSandbox,
            permissionProfile: resolvedProfile,
          },
          models,
          efforts,
          modes: [
            { id: 'on-request', name: '按需审批 (on-request)', description: '写入/命令按策略询问用户审批' },
            { id: 'untrusted', name: '严格审批 (untrusted)', description: '非白名单命令均需确认' },
            { id: 'never', name: '自动执行 (never)', description: '不弹审批确认，受沙箱约束执行' },
          ],
          sandboxes: [
            { id: 'read-only', name: '只读 (read-only)', description: '仅允许读取文件，禁止写入' },
            { id: 'workspace-write', name: '工作区可写 (workspace-write)', description: '仅允许修改当前工作目录内文件' },
            { id: 'danger-full-access', name: '完全访问 (full-access)', description: '无沙箱限制，谨慎使用' },
          ],
          syncContract: this.syncContract,
        },
        { profileOverride: resolvedProfile },
      )
    } catch {
      return null
    }
  }

  async _readLocalSessionsFast({ includeArchived = false, workspacePaths = null } = {}) {
    const codexHome = this._codexHomeDir()
    const dbPath = join(codexHome, 'state_5.sqlite')
    if (!existsSync(dbPath)) return null
    let db = null
    try {
      const { DatabaseSync } = await import('node:sqlite')
      db = new DatabaseSync(dbPath, { readOnly: true })
      const normWorkspaces = Array.isArray(workspacePaths)
        ? [...new Set(workspacePaths.map((p) => String(p || '').trim().replace(/\/+$/, '')).filter(Boolean))]
        : []
      const filterByWorkspaces = Array.isArray(workspacePaths)
      const escapeLike = (s) => s.replace(/[\\%_]/g, (m) => `\\${m}`)
      const whereParts = []
      const whereParams = []
      if (filterByWorkspaces) {
        const home = homedir().replace(/\/+$/, '')
        const cwdClauses = ["cwd = ''", 'cwd IS NULL']
        if (home) {
          cwdClauses.push('cwd = ?')
          whereParams.push(home)
        }
        for (const wp of normWorkspaces) {
          cwdClauses.push('cwd = ?')
          whereParams.push(wp)
          cwdClauses.push("cwd LIKE ? ESCAPE '\\'")
          whereParams.push(`${escapeLike(wp)}/%`)
        }
        whereParts.push(`(${cwdClauses.join(' OR ')})`)
      }
      const stripSqlEnvelope = (col) => `
        CASE
          WHEN instr(${col}, '<!-- uaw-branch-context:end -->') > 0
            THEN substr(${col}, instr(${col}, '<!-- uaw-branch-context:end -->') + 31, 260)
          WHEN instr(${col}, '<!-- uaw-bot-context:end -->') > 0
            THEN substr(${col}, instr(${col}, '<!-- uaw-bot-context:end -->') + 28, 260)
          WHEN instr(${col}, '</workspace_context>') > 0
            THEN substr(${col}, instr(${col}, '</workspace_context>') + 20, 260)
          ELSE substr(${col}, 1, 260)
        END
      `
      const cols = `
        id, created_at, updated_at, cwd, title, name,
        ${stripSqlEnvelope('preview')} AS preview,
        ${stripSqlEnvelope('first_user_message')} AS first_user_message,
        archived, source, model, reasoning_effort, git_branch, git_sha, git_origin_url
      `
      const activeWhere = ['archived = 0', ...whereParts].join(' AND ')
      const activeLimit = filterByWorkspaces ? 500 : 200
      const activeStmt = db.prepare(`
        SELECT ${cols}
        FROM threads
        WHERE ${activeWhere}
        ORDER BY updated_at DESC
        LIMIT ${activeLimit}
      `)
      const activeRows = activeStmt.all(...whereParams)
      let archivedRows = []
      if (includeArchived) {
        const archWhere = ['archived != 0', ...whereParts].join(' AND ')
        const archLimit = filterByWorkspaces ? 100 : 50
        const archStmt = db.prepare(`
          SELECT ${cols}
          FROM threads
          WHERE ${archWhere}
          ORDER BY updated_at DESC
          LIMIT ${archLimit}
        `)
        archivedRows = archStmt.all(...whereParams)
      }
      return [...activeRows, ...archivedRows].map((t) => {
        const preview = cleanSessionSnippet(t.preview || '', 240) || cleanSessionSnippet(t.first_user_message || '', 240)
        const firstLine = preview ? preview.split(/\r?\n/)[0].slice(0, 90) : ''
        const title =
          cleanSessionSnippet(t.name || '', 160) ||
          cleanSessionSnippet(t.title || '', 160) ||
          firstLine ||
          'Codex 会话'
        const gitInfo =
          t.git_branch || t.git_sha || t.git_origin_url
            ? {
                branch: t.git_branch || null,
                sha: t.git_sha || null,
                originUrl: t.git_origin_url || null,
              }
            : null
        const liveState = this.threadState.get(this._threadKey('local', t.id))
        return {
          nativeSessionId: t.id,
          targetId: 'local',
          title,
          preview,
          cwd: t.cwd || '',
          createdAt: isoFromUnix(t.created_at),
          updatedAt: isoFromUnix(t.updated_at),
          status: liveState?.activeTurnId ? 'running' : 'idle',
          model: t.model || null,
          effort: t.reasoning_effort || null,
          source: t.source || 'codex',
          archivedNative: Boolean(t.archived),
          gitInfo,
          ephemeral: false,
        }
      })
    } catch {
      return null
    } finally {
      try { db?.close() } catch {}
    }
  }

  async init(hostApi) {
    this.hostApi = hostApi
    this.resolvedLocalBinary = await discoverCodexBinary(this.binaryOverride)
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
    for (const req of this.pendingServerRequests.values()) {
      req.reject(new Error('Codex plugin disposed'))
    }
    this.pendingServerRequests.clear()
    for (const conn of this.connections.values()) {
      conn.rpc?.close()
      conn.proc?.kill?.()
    }
    this.connections.clear()
    this._connecting.clear()
    this._resumingThreads.clear()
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

    let conn = null
    const connecting = (async () => {
      const rpc = new JsonRpcClient({ label: `codex:${targetId}` })
      let proc = null
      let binaryUsed = ''
      let mcpBridgeInjected = false

      if (target.kind === 'ws') {
        const headers = {}
        if (target.wsTokenEnv && process.env[target.wsTokenEnv]) {
          headers.Authorization = `Bearer ${process.env[target.wsTokenEnv]}`
        }
        await rpc.connectWebSocket(target.wsUrl, { headers })
        binaryUsed = target.wsUrl
      } else {
        if (target.kind === 'local') {
          if (!this.resolvedLocalBinary) {
            this.resolvedLocalBinary = await discoverCodexBinary(this.binaryOverride)
          }
          if (!this.resolvedLocalBinary) {
            throw new Error('未在本机检测到 codex 可执行文件（已检查 PATH、VS Code 扩展目录与 ChatGPT.app）')
          }
          binaryUsed = this.resolvedLocalBinary
          const mcpSpec = this.hostApi?.getMcpBridgeSpec?.() || null
          const mcpArgs = buildCodexMcpArgs(mcpSpec)
          mcpBridgeInjected = mcpArgs.length > 0
          proc = spawnStdioProcess({
            target,
            command: this.resolvedLocalBinary,
            args: ['app-server', '--stdio', ...mcpArgs],
          })
        } else {
          binaryUsed = target.codexBin || 'codex'
          proc = spawnStdioProcess({
            target,
            command: binaryUsed,
            args: ['app-server', '--stdio'],
          })
        }
        rpc.attachStreams(proc.stdout, proc.stdin, proc.stderr, () => proc?.kill())
      }

      conn = {
        targetId,
        target,
        rpc,
        proc,
        binaryUsed,
        mcpBridgeInjected,
        ready: false,
        initResult: null,
        loadedThreads: new Set(),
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
        // Reject pending requests tied to this connection
        for (const [reqId, pending] of this.pendingServerRequests.entries()) {
          if (pending.targetId === targetId) {
            this.pendingServerRequests.delete(reqId)
            this.hostApi?.resolvePendingRequest(reqId, { cancelled: true, reason: 'connection_closed' })
            pending.reject(err)
          }
        }
        this.hostApi?.logDiagnostic('info', `[${targetId}] codex app-server closed: ${err?.message || 'closed'}`)
      })

      const initResult = await rpc.request('initialize', {
        clientInfo: { name: 'unified-agent-workspace', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      })
      rpc.notify('initialized')
      conn.initResult = initResult
      conn.ready = true
      conn.lastActivityAt = Date.now()
      this._ensureIdleSweeper()
      this.hostApi?.logDiagnostic(
        'info',
        `[${targetId}] Connected to codex app-server (${initResult?.userAgent || binaryUsed})${mcpBridgeInjected ? ' [uaw-bridge MCP injected]' : ''}`,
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

  _threadKey(targetId, threadId) {
    return `${targetId}:${threadId}`
  }

  _handleNotification(targetId, method, params = {}) {
    this._touchConnection(targetId)
    if (method === 'account/rateLimits/updated') {
      const quota = normalizeCodexRateLimits(params)
      this._lastQuota.set(targetId, quota)
      this.hostApi?.emitQuota(targetId, quota)
      return
    }
    if (method === 'account/updated') {
      void this.getRuntimeStatus(targetId)
        .then((status) => this.hostApi?.emitRuntimeStatus(targetId, status))
        .catch(() => {})
      return
    }

    const threadId = params?.threadId || params?.thread?.id
    if (!threadId) return
    const tKey = this._threadKey(targetId, threadId)
    const state = this.threadState.get(tKey) || {}
    const turnId = params?.turnId || params?.turn?.id || state.activeTurnId || 'turn-live'

    switch (method) {
      case 'turn/started': {
        const id = params?.turn?.id || turnId
        this.threadState.set(tKey, { ...state, activeTurnId: id })
        this.hostApi?.emitSessionEvent(targetId, threadId, {
          type: 'turn.started',
          turnId: id,
        })
        break
      }
      case 'item/started':
      case 'item/completed': {
        const item = normalizeCodexItem(params?.item)
        if (!item) return
        if (method === 'item/started') {
          if (item.type === 'assistant_message' || item.type === 'reasoning') item.streaming = true
          if (item.type === 'command_execution' || item.type === 'file_change' || item.type === 'tool_call') {
            item.status = 'running'
          }
        }
        this.hostApi?.emitSessionEvent(targetId, threadId, {
          type: 'item.upsert',
          turnId,
          item,
        })
        break
      }
      case 'item/agentMessage/delta':
        this.hostApi?.emitSessionEvent(targetId, threadId, {
          type: 'item.delta',
          turnId,
          itemId: params.itemId,
          itemType: 'assistant_message',
          field: 'text',
          delta: params.delta || '',
        })
        break
      case 'item/reasoning/textDelta':
        this.hostApi?.emitSessionEvent(targetId, threadId, {
          type: 'item.delta',
          turnId,
          itemId: params.itemId,
          itemType: 'reasoning',
          field: 'text',
          delta: params.delta || '',
        })
        break
      case 'item/reasoning/summaryTextDelta':
        this.hostApi?.emitSessionEvent(targetId, threadId, {
          type: 'item.delta',
          turnId,
          itemId: params.itemId,
          itemType: 'reasoning',
          field: 'summary',
          delta: params.delta || '',
        })
        break
      case 'item/commandExecution/outputDelta':
        this.hostApi?.emitSessionEvent(targetId, threadId, {
          type: 'item.delta',
          turnId,
          itemId: params.itemId,
          itemType: 'command_execution',
          field: 'output',
          delta: params.delta || '',
        })
        break
      case 'item/plan/delta':
        this.hostApi?.emitSessionEvent(targetId, threadId, {
          type: 'item.delta',
          turnId,
          itemId: params.itemId,
          itemType: 'plan',
          field: 'text',
          delta: params.delta || '',
        })
        break
      case 'turn/diff/updated':
        this.hostApi?.emitSessionEvent(targetId, threadId, {
          type: 'session.meta',
          diff: params.diff || '',
        })
        break
      case 'turn/plan/updated':
        this.hostApi?.emitSessionEvent(targetId, threadId, {
          type: 'session.meta',
          plan: params.plan || params.explanation || null,
        })
        break
      case 'thread/tokenUsage/updated': {
        const u = params?.tokenUsage || {}
        const last = u.last || u.total || {}
        this.hostApi?.emitSessionEvent(targetId, threadId, {
          type: 'session.usage',
          usage: {
            inputTokens: last.inputTokens ?? last.input_tokens ?? 0,
            outputTokens: last.outputTokens ?? last.output_tokens ?? 0,
            cachedInputTokens: last.cachedInputTokens ?? last.cached_input_tokens ?? 0,
            reasoningTokens: last.reasoningOutputTokens ?? last.reasoning_output_tokens ?? 0,
            totalTokens: u.total?.totalTokens ?? u.total?.total_tokens ?? last.totalTokens ?? 0,
            contextWindow: u.modelContextWindow ?? u.model_context_window ?? null,
          },
        })
        break
      }
      case 'thread/name/updated':
        if (params.threadName || params.name) {
          this.hostApi?.emitSessionEvent(targetId, threadId, {
            type: 'session.meta',
            title: params.threadName || params.name,
          })
        }
        break
      case 'thread/status/changed': {
        const st = params?.status?.type || params?.status
        const mapped = st === 'active' || st === 'running' ? 'running' : st === 'systemError' ? 'error' : 'idle'
        this.hostApi?.emitSessionEvent(targetId, threadId, { type: 'session.status', status: mapped })
        break
      }
      case 'thread/reverted': {
        this.threadState.set(tKey, { ...state, activeTurnId: null })
        break
      }
      case 'turn/completed': {
        const id = params?.turn?.id || turnId
        this.threadState.set(tKey, { ...state, activeTurnId: null })
        const status = normalizeStatus(params?.turn?.status)
        this.hostApi?.emitSessionEvent(targetId, threadId, {
          type: 'turn.completed',
          turnId: id,
          status,
          error: params?.turn?.error?.message || null,
          durationMs: typeof params?.turn?.durationMs === 'number' ? params.turn.durationMs : null,
        })
        break
      }
      case 'error':
        this.hostApi?.logDiagnostic('error', `[${targetId}] ${params?.message || JSON.stringify(params)}`)
        break
      default:
        break
    }
  }

  _handleServerRequest(targetId, method, params = {}, rpcId) {
    const threadId = params?.threadId || 'unknown'
    const requestId = `codex-${targetId}-${rpcId}-${Date.now()}`

    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'item/permissions/requestApproval' ||
      method === 'execCommandApproval' ||
      method === 'applyPatchApproval'
    ) {
      const isCmd = method.includes('command') || method.includes('Command')
      const isPerm = method.includes('permissions')
      // In unified `accept-edits` mode, automatically accept workspace file edits
      // while keeping shell command & extra permission approvals interactive.
      const threadMeta = this.threadState.get(this._threadKey(targetId, threadId))
      if (!isCmd && !isPerm && threadMeta?.permissionProfile === 'accept-edits') {
        return { decision: 'accept' }
      }
      const options = isPerm
        ? [
            { id: 'accept', label: '授予本次权限', tone: 'primary' },
            { id: 'acceptForSession', label: '本会话自动允许', tone: 'secondary' },
            { id: 'decline', label: '拒绝', tone: 'danger' },
          ]
        : [
            { id: 'accept', label: '允许本次', tone: 'primary' },
            { id: 'acceptForSession', label: '本会话允许', tone: 'secondary' },
            { id: 'decline', label: '拒绝并继续', tone: 'danger' },
            { id: 'cancel', label: '拒绝并中断', tone: 'danger' },
          ]
      const summary = isCmd
        ? params.command || (Array.isArray(params.argv) ? params.argv.join(' ') : '执行终端命令')
        : isPerm
          ? params.reason || '请求附加沙箱权限'
          : params.reason || '修改工作区文件'

      return new Promise((resolve, reject) => {
        this.pendingServerRequests.set(requestId, {
          targetId,
          threadId,
          kind: 'approval',
          rawMethod: method,
          params,
          resolve,
          reject,
        })
        this.hostApi?.registerPendingRequest({
          requestId,
          kind: 'approval',
          targetId,
          nativeSessionId: threadId,
          title: isCmd ? 'Codex 请求执行命令' : isPerm ? 'Codex 请求额外权限' : 'Codex 请求修改文件',
          summary,
          command: params.command || '',
          cwd: params.cwd || '',
          reason: params.reason || '',
          diff: params.diff || '',
          details: params,
          options,
        })
      })
    }

    if (method === 'item/tool/requestUserInput') {
      const questions = Array.isArray(params.questions) ? params.questions : []
      return new Promise((resolve, reject) => {
        this.pendingServerRequests.set(requestId, {
          targetId,
          threadId,
          kind: 'user_input',
          rawMethod: method,
          params,
          resolve,
          reject,
        })
        this.hostApi?.registerPendingRequest({
          requestId,
          kind: 'user_input',
          targetId,
          nativeSessionId: threadId,
          title: 'Codex 需要你的决策',
          questions: questions.map((q) => ({
            id: q.id,
            header: q.header || '',
            question: q.question || '',
            isOther: Boolean(q.isOther),
            isSecret: Boolean(q.isSecret),
            options: Array.isArray(q.options) ? q.options : [],
          })),
        })
      })
    }

    if (method === 'mcpServer/elicitation/request') {
      const meta = params?._meta && typeof params._meta === 'object' ? params._meta : {}
      const schemaProps =
        params?.requestedSchema && typeof params.requestedSchema === 'object' && params.requestedSchema.properties
          ? Object.keys(params.requestedSchema.properties)
          : []
      const isToolApproval =
        params?.mode === 'form' && (meta.codex_approval_kind === 'mcp_tool_call' || schemaProps.length === 0)
      if (!isToolApproval) {
        return { action: 'decline', content: null, _meta: null }
      }
      const serverName = String(params?.serverName || 'mcp')
      const toolName = String(meta.tool_name || '').trim()
      const toolParams = meta.tool_params && typeof meta.tool_params === 'object' ? meta.tool_params : null
      const actionLabel =
        toolParams?.workspace && toolParams?.action
          ? `${toolName || 'mcp'} (${toolParams.workspace}.${toolParams.action})`
          : toolName || params?.message || '调用 MCP 工具'
      const persistScopes = Array.isArray(meta.persist) ? meta.persist : []
      const options = [{ id: 'accept', label: '允许本次', tone: 'primary' }]
      if (persistScopes.includes('session')) {
        options.push({ id: 'acceptForSession', label: '本会话允许', tone: 'secondary' })
      }
      options.push(
        { id: 'decline', label: '拒绝并继续', tone: 'danger' },
        { id: 'cancel', label: '拒绝并中断', tone: 'danger' },
      )
      return new Promise((resolve, reject) => {
        this.pendingServerRequests.set(requestId, {
          targetId,
          threadId,
          kind: 'approval',
          rawMethod: method,
          params,
          resolve,
          reject,
        })
        this.hostApi?.registerPendingRequest({
          requestId,
          kind: 'approval',
          targetId,
          nativeSessionId: threadId,
          title: `Codex 请求调用 MCP 工具 · ${serverName}`,
          summary: actionLabel,
          reason: String(params?.message || meta.tool_description || ''),
          details: params,
          options,
        })
      })
    }

    throw new Error(`Unsupported Codex server request: ${method}`)
  }

  async respondApproval(requestId, decision) {
    const pending = this.pendingServerRequests.get(requestId)
    if (!pending) throw new Error(`Codex 审批请求不存在: ${requestId}`)
    this.pendingServerRequests.delete(requestId)
    const choice = typeof decision === 'string' ? decision : decision?.optionId || decision?.decision || 'decline'
    let payload
    if (pending.rawMethod === 'item/permissions/requestApproval') {
      payload =
        choice === 'accept' || choice === 'acceptForSession'
          ? {
              permissions: pending.params?.permissions || {},
              scope: choice === 'acceptForSession' ? 'session' : 'turn',
            }
          : { permissions: {}, scope: 'turn' }
    } else if (pending.rawMethod === 'mcpServer/elicitation/request') {
      if (choice === 'accept') {
        payload = { action: 'accept', content: {}, _meta: null }
      } else if (choice === 'acceptForSession') {
        payload = { action: 'accept', content: {}, _meta: { persist: 'session' } }
      } else if (choice === 'cancel') {
        payload = { action: 'cancel', content: null, _meta: null }
      } else {
        payload = { action: 'decline', content: null, _meta: null }
      }
    } else if (pending.rawMethod === 'execCommandApproval' || pending.rawMethod === 'applyPatchApproval') {
      payload = { decision: choice === 'accept' ? 'approved' : choice === 'acceptForSession' ? 'approved_for_session' : 'denied' }
    } else {
      payload = { decision: choice }
    }
    this.hostApi?.resolvePendingRequest(requestId, { decision: choice })
    pending.resolve(payload)
  }

  async respondUserInput(requestId, answers) {
    const pending = this.pendingServerRequests.get(requestId)
    if (!pending) throw new Error(`Codex 问答请求不存在: ${requestId}`)
    this.pendingServerRequests.delete(requestId)
    const formatted = {}
    for (const [qid, val] of Object.entries(answers || {})) {
      formatted[qid] = {
        answers: Array.isArray(val) ? val.map(String) : val != null ? [String(val)] : [],
      }
    }
    this.hostApi?.resolvePendingRequest(requestId, { answers: formatted })
    pending.resolve({ answers: formatted })
  }

  async getRuntimeStatus(targetId = 'local') {
    if (this._canUseLocalDiskFastPath(targetId)) {
      const fast = await this._readLocalStatusFast()
      if (fast) return fast
    }
    try {
      const conn = await this._ensureConnection(targetId)
      let acc = conn.cachedAccount
      if (!acc || Date.now() - (conn.cachedAccountAt || 0) > 60_000) {
        acc = await conn.rpc.request('account/read', { refreshToken: false })
        conn.cachedAccount = acc
        conn.cachedAccountAt = Date.now()
      }
      const account = acc?.account || null
      return {
        state: account ? 'ready' : 'auth_required',
        available: true,
        authenticated: Boolean(account),
        version: this.localVersion || conn.initResult?.userAgent || 'codex app-server',
        binary: conn.binaryUsed,
        codexHome: conn.initResult?.codexHome || null,
        account: account
          ? {
              type: account.type || 'chatgpt',
              email: account.email || '',
              planType: account.planType || '',
              workspaceName: account.workspaceName || '',
              userId: acc.userId || '',
            }
          : null,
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

  async refreshQuota(targetId = 'local', { passive = false } = {}) {
    if (passive && !this._hasReadyConnection(targetId)) {
      return this._lastQuota.get(targetId) || null
    }
    const conn = await this._ensureConnection(targetId)
    const res = await conn.rpc.request('account/rateLimits/read', {})
    const quota = normalizeCodexRateLimits(res)
    this._lastQuota.set(targetId, quota)
    return quota
  }

  async getConfig(targetId = 'local', nativeSessionId = null) {
    if (this._canUseLocalDiskFastPath(targetId)) {
      const fast = await this._readLocalConfigFast(nativeSessionId)
      if (fast) return fast
    }
    const conn = await this._ensureConnection(targetId)
    let modelsRes = conn.cachedModelsRes || null
    let cfgRes = conn.cachedCfgRes || null
    const cacheFresh = modelsRes && cfgRes && Date.now() - (conn.cachedConfigAt || 0) < 5 * 60_000
    if (!cacheFresh) {
      ;[modelsRes, cfgRes] = await Promise.all([
        conn.rpc.request('model/list', { limit: 50 }),
        conn.rpc.request('config/read', { includeLayers: false }),
      ])
      conn.cachedModelsRes = modelsRes
      conn.cachedCfgRes = cfgRes
      conn.cachedConfigAt = Date.now()
    }
    const cfg = cfgRes?.config || {}
    const models = (modelsRes?.data || [])
      .filter((m) => !m.hidden)
      .map((m) => ({
        id: m.model || m.id,
        name: m.displayName || m.model || m.id,
        description: m.description || '',
        defaultEffort: m.defaultReasoningEffort || 'medium',
        supportedEfforts: (m.supportedReasoningEfforts || []).map((e) => ({
          id: e.reasoningEffort,
          label: e.reasoningEffort,
          description: e.description || '',
        })),
        modalities: m.inputModalities || ['text'],
      }))

    const override = nativeSessionId ? this.threadState.get(this._threadKey(targetId, nativeSessionId)) : null
    const currentModel = override?.model || cfg.model || models[0]?.id || ''
    const matchedModel = models.find((m) => m.id === currentModel) || models[0]
    const efforts = matchedModel?.supportedEfforts?.length
      ? matchedModel.supportedEfforts
      : [
          { id: 'low', label: 'low' },
          { id: 'medium', label: 'medium' },
          { id: 'high', label: 'high' },
          { id: 'xhigh', label: 'xhigh' },
        ]

    const nativeMode = override?.approvalPolicy || cfg.approval_policy || 'on-request'
    const nativeSandbox = override?.sandbox || cfg.sandbox_mode || 'workspace-write'
    const resolvedProfile =
      override?.permissionProfile ||
      inferUnifiedPermissionProfile('codex', { current: { mode: nativeMode, sandbox: nativeSandbox } }, 'default')

    return applyUnifiedPermissionToConfig(
      'codex',
      {
        source: 'codex:config/read+model/list',
        current: {
          model: currentModel,
          effort: override?.effort || cfg.model_reasoning_effort || matchedModel?.defaultEffort || 'medium',
          mode: nativeMode,
          sandbox: nativeSandbox,
          permissionProfile: resolvedProfile,
        },
        models,
        efforts,
        modes: [
          { id: 'on-request', name: '按需审批 (on-request)', description: '写入/命令按策略询问用户审批' },
          { id: 'untrusted', name: '严格审批 (untrusted)', description: '非白名单命令均需确认' },
          { id: 'never', name: '自动执行 (never)', description: '不弹审批确认，受沙箱约束执行' },
        ],
        sandboxes: [
          { id: 'read-only', name: '只读 (read-only)', description: '仅允许读取文件，禁止写入' },
          { id: 'workspace-write', name: '工作区可写 (workspace-write)', description: '仅允许修改当前工作目录内文件' },
          { id: 'danger-full-access', name: '完全访问 (full-access)', description: '无沙箱限制，谨慎使用' },
        ],
        syncContract: this.syncContract,
      },
      { profileOverride: resolvedProfile },
    )
  }

  async updateConfig(patch = {}, targetId = 'local', nativeSessionId = null) {
    const conn = await this._ensureConnection(targetId)
    const prevThread = nativeSessionId ? this.threadState.get(this._threadKey(targetId, nativeSessionId)) || {} : {}
    const permRes = resolveUnifiedPermissionPatch(patch, prevThread.permissionProfile || 'default')
    const nativePerm = permRes.changed ? toNativePermission('codex', permRes.profile) : null

    if (nativeSessionId) {
      const tKey = this._threadKey(targetId, nativeSessionId)
      this.threadState.set(tKey, {
        ...prevThread,
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
        ...(nativePerm
          ? {
              permissionProfile: nativePerm.profile,
              approvalPolicy: nativePerm.approvalPolicy,
              sandbox: nativePerm.sandbox,
            }
          : {}),
      })
    }

    if (patch.persistGlobal || !nativeSessionId) {
      conn.cachedConfigAt = 0
      const writes = []
      if (patch.model) writes.push(['model', patch.model])
      if (patch.effort) writes.push(['model_reasoning_effort', patch.effort])
      if (nativePerm?.approvalPolicy) writes.push(['approval_policy', nativePerm.approvalPolicy])
      if (nativePerm?.sandbox) writes.push(['sandbox_mode', nativePerm.sandbox])
      for (const [keyPath, value] of writes) {
        await conn.rpc.request('config/value/write', {
          keyPath,
          value,
          mergeStrategy: 'replace',
        })
      }
    }
    return this.getConfig(targetId, nativeSessionId)
  }

  async listSessions({ targetId = 'local', includeArchived = false, workspacePaths = null } = {}) {
    if (this._canUseLocalSessionDbFastPath(targetId)) {
      const fast = await this._readLocalSessionsFast({ includeArchived, workspacePaths })
      if (fast) return fast
    }
    const conn = await this._ensureConnection(targetId)
    const fetchPaged = async (archived, maxPages, pageLimit) => {
      const out = []
      const seen = new Set()
      let cursor
      for (let page = 0; page < maxPages; page++) {
        const res = await conn.rpc.request('thread/list', {
          limit: pageLimit,
          archived,
          ...(cursor ? { cursor } : {}),
        })
        const batch = Array.isArray(res?.data) ? res.data : []
        for (const t of batch) {
          if (!t?.id || seen.has(t.id)) continue
          seen.add(t.id)
          out.push({ ...t, _archived: archived })
        }
        if (!res?.nextCursor || batch.length === 0) break
        cursor = res.nextCursor
      }
      return out
    }
    const [activeRows, archivedRows] = await Promise.all([
      fetchPaged(false, 2, 100),
      includeArchived ? fetchPaged(true, 1, 50).catch(() => []) : Promise.resolve([]),
    ])
    const rows = [...activeRows, ...archivedRows]
    return rows.map((t) => {
      const cleanPreview = cleanSessionSnippet(t.preview || '', 240)
      const firstLine = cleanPreview ? cleanPreview.split(/\r?\n/)[0].slice(0, 90) : ''
      return {
        nativeSessionId: t.id,
        targetId,
        title: cleanSessionSnippet(t.name || '', 160) || firstLine || 'Codex 会话',
        preview: cleanPreview,
        cwd: t.cwd || '',
        createdAt: isoFromUnix(t.createdAt),
        updatedAt: isoFromUnix(t.updatedAt),
        status: t.status?.type === 'active' ? 'running' : 'idle',
        model: t.model || null,
        effort: t.reasoningEffort || null,
        source: t.source || 'codex',
        archivedNative: Boolean(t._archived),
        gitInfo: t.gitInfo || null,
        ephemeral: Boolean(t.ephemeral),
      }
    })
  }

  async createSession({ targetId = 'local', cwd, model, effort, mode, sandbox, permissionProfile } = {}) {
    const conn = await this._ensureConnection(targetId)
    const permRes = resolveUnifiedPermissionPatch({ permissionProfile, mode, sandbox }, 'default')
    const nativePerm = permRes.changed ? toNativePermission('codex', permRes.profile) : null
    const effectiveMode = nativePerm?.approvalPolicy || mode || undefined
    const effectiveSandbox = nativePerm?.sandbox || sandbox || undefined
    const isLocal = !conn.target || conn.target.kind === 'local'
    const effectiveCwd = cwd || (isLocal ? process.cwd() : conn.target?.remoteCwd || '')
    const params = {
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(model ? { model } : {}),
      ...(effectiveMode ? { approvalPolicy: effectiveMode } : {}),
      ...(effectiveSandbox ? { sandbox: effectiveSandbox } : {}),
    }
    const res = await conn.rpc.request('thread/start', params)
    const thread = res?.thread || {}
    const id = thread.id
    conn.loadedThreads.add(id)
    const tKey = this._threadKey(targetId, id)
    this.threadState.set(tKey, {
      model: res?.model || model || thread.model || null,
      effort: res?.reasoningEffort || effort || thread.reasoningEffort || null,
      approvalPolicy: res?.approvalPolicy || effectiveMode || null,
      sandbox: res?.sandbox?.type || effectiveSandbox || null,
      permissionProfile: nativePerm?.profile || permissionProfile || null,
      activeTurnId: null,
      cwd: thread.cwd || params.cwd || '',
      title: thread.name || '新 Codex 会话',
      createdAt: isoFromUnix(thread.createdAt) || new Date().toISOString(),
      updatedAt: isoFromUnix(thread.updatedAt) || new Date().toISOString(),
      gitInfo: thread.gitInfo || null,
    })
    const config = await this.getConfig(targetId, id)
    return {
      nativeSessionId: id,
      title: thread.name || '新 Codex 会话',
      cwd: thread.cwd || params.cwd,
      createdAt: isoFromUnix(thread.createdAt) || new Date().toISOString(),
      updatedAt: isoFromUnix(thread.updatedAt) || new Date().toISOString(),
      status: 'idle',
      model: config.current.model,
      effort: config.current.effort,
      mode: config.current.mode,
      gitInfo: thread.gitInfo || null,
      turns: [],
      config,
      commands: [],
    }
  }

  async _readLocalSessionFast(nativeSessionId) {
    const codexHome = this._codexHomeDir()
    const dbPath = join(codexHome, 'state_5.sqlite')
    if (!existsSync(dbPath)) return null
    let db = null
    let row = null
    try {
      const { DatabaseSync } = await import('node:sqlite')
      db = new DatabaseSync(dbPath, { readOnly: true })
      row = db
        .prepare(
          `SELECT id, rollout_path, created_at, updated_at, cwd, title, name,
                  preview, first_user_message, has_user_event, archived, source,
                  model, reasoning_effort, git_branch, git_sha, git_origin_url
           FROM threads WHERE id = ? LIMIT 1`,
        )
        .get(nativeSessionId)
    } catch {
      return null
    } finally {
      try { db?.close() } catch {}
    }
    if (!row || !row.rollout_path || !existsSync(row.rollout_path)) return null

    try {
      const st = await stat(row.rollout_path)
      if (!st.isFile() || st.size > 128 * 1024 * 1024) return null
      const readRolloutFiltered = async () => {
        if (st.size <= 4 * 1024 * 1024) {
          return readFile(row.rollout_path, 'utf8')
        }
        // Stream large rollout JSONL files line-by-line and discard bulky non-relevant records
        // (such as raw response_item / base64 payloads) so V8 heap never spikes on 20-80MB logs.
        const kept = []
        let keptChars = 0
        const MAX_KEPT_CHARS = 32 * 1024 * 1024
        const stream = createReadStream(row.rollout_path, { encoding: 'utf8' })
        const rl = createInterface({ input: stream, crlfDelay: Infinity })
        try {
          for await (const line of rl) {
            if (!line || line.length < 10) continue
            if (!line.includes('"event_msg"') && !line.includes('"turn_context"') && !line.includes('"session_meta"')) {
              continue
            }
            if (keptChars + line.length > MAX_KEPT_CHARS) continue
            kept.push(line)
            keptChars += line.length + 1
          }
        } finally {
          rl.close()
          stream.destroy()
        }
        return kept.join('\n')
      }
      const [rawText, fastConfig] = await Promise.all([
        readRolloutFiltered(),
        this._readLocalConfigFast(nativeSessionId),
      ])
      if (!fastConfig) return null
      const parsed = parseCodexRolloutJsonl(rawText)
      // Safety fallback: if Codex recorded a user event in SQLite but our rollout parser found 0 turns
      // (e.g. an older legacy rollout format), fall back to `codex app-server` `thread/read`.
      if (row.has_user_event && parsed.turns.length === 0) {
        return null
      }
      const tKey = this._threadKey('local', nativeSessionId)
      const existing = this.threadState.get(tKey) || {}
      const effectiveModel = existing.model || parsed.meta.model || row.model || fastConfig.current?.model || null
      const effectiveEffort =
        existing.effort || parsed.meta.effort || row.reasoning_effort || fastConfig.current?.effort || null
      const effectiveCwd = row.cwd || parsed.meta.cwd || existing.cwd || ''
      const firstRolloutUser = cleanSessionSnippet(
        parsed.turns[0]?.items?.find((i) => i.type === 'user_message')?.text || '',
        240,
      )
      const preview =
        cleanSessionSnippet(row.preview || '', 240) ||
        cleanSessionSnippet(row.first_user_message || '', 240) ||
        firstRolloutUser
      const firstLine = preview ? preview.split(/\r?\n/)[0].slice(0, 90) : ''
      const title =
        cleanSessionSnippet(row.name || '', 160) ||
        cleanSessionSnippet(row.title || '', 160) ||
        cleanSessionSnippet(existing.title || '', 160) ||
        firstLine ||
        'Codex 会话'
      const gitInfo =
        row.git_branch || row.git_sha || row.git_origin_url
          ? {
              branch: row.git_branch || null,
              sha: row.git_sha || null,
              originUrl: row.git_origin_url || null,
            }
          : existing.gitInfo || null

      this.threadState.set(tKey, {
        ...existing,
        model: effectiveModel,
        effort: effectiveEffort,
        cwd: effectiveCwd,
        title,
        gitInfo,
      })

      const config = {
        ...fastConfig,
        current: {
          ...fastConfig.current,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        },
      }
      return {
        nativeSessionId,
        title,
        preview,
        cwd: effectiveCwd,
        createdAt: isoFromUnix(row.created_at),
        updatedAt: isoFromUnix(row.updated_at),
        status: existing.activeTurnId ? 'running' : 'idle',
        model: config.current.model,
        effort: config.current.effort,
        mode: config.current.mode,
        gitInfo,
        usage: parsed.usage || null,
        turns: parsed.turns,
        config,
        commands: [],
      }
    } catch {
      return null
    }
  }

  async _readRemoteSessionFast(targetId, nativeSessionId, { cwd = '' } = {}) {
    if (!/^[A-Za-z0-9._-]{4,128}$/.test(String(nativeSessionId || ''))) return null
    const target = this.hostApi?.getTarget?.(targetId)
    if (!target || target.kind !== 'ssh' || !target.host) return null
    const sshArgs = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', ...buildSshControlArgs()]
    if (target.port) sshArgs.push('-p', String(target.port))
    if (target.identityFile) sshArgs.push('-i', String(target.identityFile))
    const dest = target.user ? `${target.user}@${target.host}` : target.host
    // Filter out bulky `world_state`/`response_item`/`encrypted_content` ON the remote server
    // and gzip before transfer — turns a 10MB rollout into ~50-200KB in ~150-350ms!
    const script = [
      `f=$(find "$HOME/.codex/sessions" "$HOME/.codex/archived_sessions" -maxdepth 4 -type f -name "*${nativeSessionId}.jsonl" 2>/dev/null | head -n 1)`,
      `[ -s "$f" ] || exit 1`,
      `grep -E '"(event_msg|turn_context|session_meta)"' "$f" | gzip -1`,
    ].join('; ')
    sshArgs.push(dest, script)
    try {
      const [{ stdout }, fastConfig] = await Promise.all([
        execFileAsync('ssh', sshArgs, {
          env: enrichedEnv(),
          timeout: 8000,
          encoding: 'buffer',
          maxBuffer: 64 * 1024 * 1024,
        }),
        this._readLocalConfigFast(nativeSessionId).catch(() => null),
      ])
      if (!stdout || !stdout.length) return null
      const rawText = gunzipSync(stdout).toString('utf8')
      const parsed = parseCodexRolloutJsonl(rawText)
      if (!parsed.turns.length) return null

      const tKey = this._threadKey(targetId, nativeSessionId)
      const existing = this.threadState.get(tKey) || {}
      const effectiveModel = existing.model || parsed.meta.model || fastConfig?.current?.model || null
      const effectiveEffort = existing.effort || parsed.meta.effort || fastConfig?.current?.effort || null
      const effectiveCwd = cwd || parsed.meta.cwd || existing.cwd || target.remoteCwd || ''
      const firstUserText = stripInjectedPromptEnvelopes(
        parsed.turns[0]?.items?.find((i) => i.type === 'user_message')?.text || '',
      ).trim()
      const title =
        cleanSessionSnippet(existing.title || '', 160) ||
        (firstUserText ? firstUserText.split(/\r?\n/)[0].slice(0, 90) : 'Codex 会话')

      this.threadState.set(tKey, {
        ...existing,
        model: effectiveModel,
        effort: effectiveEffort,
        cwd: effectiveCwd,
        title,
      })

      const baseCfg = fastConfig || {
        source: 'codex:remote-fast',
        current: { model: effectiveModel || '', effort: effectiveEffort || 'medium', mode: 'on-request', sandbox: 'workspace-write' },
        models: effectiveModel ? [{ id: effectiveModel, name: effectiveModel }] : [],
        efforts: [
          { id: 'low', label: 'low' },
          { id: 'medium', label: 'medium' },
          { id: 'high', label: 'high' },
          { id: 'xhigh', label: 'xhigh' },
        ],
        modes: [
          { id: 'on-request', name: '按需审批 (on-request)' },
          { id: 'untrusted', name: '严格审批 (untrusted)' },
          { id: 'never', name: '自动执行 (never)' },
        ],
        sandboxes: [
          { id: 'read-only', name: '只读 (read-only)' },
          { id: 'workspace-write', name: '工作区可写 (workspace-write)' },
          { id: 'danger-full-access', name: '完全访问 (full-access)' },
        ],
        syncContract: this.syncContract,
      }
      const config = {
        ...baseCfg,
        current: {
          ...baseCfg.current,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        },
      }
      return {
        nativeSessionId,
        title,
        preview: firstUserText.slice(0, 260),
        cwd: effectiveCwd,
        createdAt: parsed.turns[0]?.startedAt || null,
        updatedAt: parsed.turns[parsed.turns.length - 1]?.completedAt || parsed.turns[0]?.startedAt || null,
        status: existing.activeTurnId ? 'running' : 'idle',
        model: config.current.model,
        effort: config.current.effort,
        mode: config.current.mode,
        gitInfo: existing.gitInfo || null,
        usage: parsed.usage || null,
        turns: parsed.turns,
        config,
        commands: [],
      }
    } catch {
      return null
    }
  }

  async loadSession(nativeSessionId, { targetId = 'local', cwd = '', forceRpc = false } = {}) {
    const tKey = this._threadKey(targetId, nativeSessionId)
    if (!forceRpc && this._canUseLocalSessionDbFastPath(targetId) && !this.threadState.get(tKey)?.activeTurnId) {
      const fast = await this._readLocalSessionFast(nativeSessionId)
      if (fast) return fast
    }
    if (!forceRpc && targetId !== 'local' && !this.threadState.get(tKey)?.activeTurnId) {
      const remoteFast = await this._readRemoteSessionFast(targetId, nativeSessionId, { cwd })
      if (remoteFast) return remoteFast
    }
    const conn = await this._ensureConnection(targetId)
    const configPromise = this.getConfig(targetId, nativeSessionId)
    let res = null
    try {
      res = await conn.rpc.request('thread/read', { threadId: nativeSessionId, includeTurns: true })
    } catch (err) {
      const msg = String(err?.message || '')
      if (/list_turns|not materialized|before first user message|includeTurns|not supported/i.test(msg)) {
        try {
          res = await conn.rpc.request('thread/read', { threadId: nativeSessionId, includeTurns: false })
        } catch {
          const cached = this.threadState.get(tKey)
          if (cached || conn.loadedThreads.has(nativeSessionId)) {
            res = {
              thread: {
                id: nativeSessionId,
                name: cached?.title || '新 Codex 会话',
                cwd: cached?.cwd || '',
                gitInfo: cached?.gitInfo || null,
                turns: [],
              },
            }
          } else {
            configPromise.catch(() => {})
            throw err
          }
        }
      } else {
        configPromise.catch(() => {})
        throw err
      }
    }
    const thread = res?.thread || {}
    const existing = this.threadState.get(tKey) || {}
    this.threadState.set(tKey, {
      ...existing,
      model: existing.model || thread.model || null,
      effort: existing.effort || thread.reasoningEffort || null,
      cwd: thread.cwd || existing.cwd || '',
      title: thread.name || existing.title || '',
      gitInfo: thread.gitInfo || existing.gitInfo || null,
    })

    // Note: Do NOT eagerly block read-only session loads with `thread/resume`.
    // `sendPrompt` and `revertTurn` lazily resume the thread only when mutating it,
    // avoiding both extra RPC latency and writer-lock contention on viewed threads.
    const turns = Array.isArray(thread.turns) ? thread.turns.map(normalizeCodexTurn) : []
    const baseConfig = await configPromise
    const config = {
      ...baseConfig,
      current: {
        ...baseConfig.current,
        ...(this.threadState.get(tKey)?.model ? { model: this.threadState.get(tKey).model } : {}),
        ...(this.threadState.get(tKey)?.effort ? { effort: this.threadState.get(tKey).effort } : {}),
      },
    }
    const firstTurnUser = cleanSessionSnippet(
      turns[0]?.items?.find((i) => i.type === 'user_message')?.text || '',
      240,
    )
    const cleanPreview = cleanSessionSnippet(thread.preview || '', 240) || firstTurnUser
    const firstLine = cleanPreview ? cleanPreview.split(/\r?\n/)[0].slice(0, 90) : ''
    return {
      nativeSessionId,
      title: cleanSessionSnippet(thread.name || '', 160) || firstLine || 'Codex 会话',
      preview: cleanPreview,
      cwd: thread.cwd || '',
      createdAt: isoFromUnix(thread.createdAt),
      updatedAt: isoFromUnix(thread.updatedAt),
      status: thread.status?.type === 'active' ? 'running' : 'idle',
      model: config.current.model,
      effort: config.current.effort,
      mode: config.current.mode,
      gitInfo: thread.gitInfo || null,
      turns,
      config,
      commands: [],
    }
  }

  async forkSession(nativeSessionId, { targetId = 'local', lastTurnId = null } = {}) {
    const conn = await this._ensureConnection(targetId)
    const params = {
      threadId: nativeSessionId,
      ...(lastTurnId ? { lastTurnId } : {}),
    }
    const res = await conn.rpc.request('thread/fork', params)
    const forkedId = res?.thread?.id
    if (!forkedId) throw new Error('Codex 未返回 Fork 后的线程 ID')
    conn.loadedThreads.add(forkedId)
    return this.loadSession(forkedId, { targetId, forceRpc: true })
  }

  async _ensureThreadResumed(conn, targetId, nativeSessionId) {
    if (!nativeSessionId || conn.loadedThreads.has(nativeSessionId)) return
    const key = this._threadKey(targetId, nativeSessionId)
    const inFlight = this._resumingThreads.get(key)
    if (inFlight) {
      await inFlight
      return
    }
    const task = (async () => {
      await conn.rpc.request('thread/resume', { threadId: nativeSessionId, excludeTurns: true })
      conn.loadedThreads.add(nativeSessionId)
    })()
    this._resumingThreads.set(key, task)
    try {
      await task
    } finally {
      if (this._resumingThreads.get(key) === task) {
        this._resumingThreads.delete(key)
      }
    }
  }

  async prewarm({ targetId = 'local', nativeSessionId = '' } = {}) {
    const conn = await this._ensureConnection(targetId)
    if (nativeSessionId) {
      await this._ensureThreadResumed(conn, targetId, nativeSessionId)
    }
  }

  async revertTurn(nativeSessionId, beforeTurnId, { targetId = 'local' } = {}) {
    if (!beforeTurnId) throw new Error('缺少要回退的轮次 ID (beforeTurnId)')
    const conn = await this._ensureConnection(targetId)
    await this._ensureThreadResumed(conn, targetId, nativeSessionId)
    await conn.rpc.request('thread/revert', {
      threadId: nativeSessionId,
      beforeTurnId,
    })
    const tKey = this._threadKey(targetId, nativeSessionId)
    const state = this.threadState.get(tKey) || {}
    this.threadState.set(tKey, { ...state, activeTurnId: null })
    return this.loadSession(nativeSessionId, { targetId, forceRpc: true })
  }

  async renameSession(nativeSessionId, title, { targetId = 'local' } = {}) {
    const conn = await this._ensureConnection(targetId)
    await conn.rpc.request('thread/name/set', { threadId: nativeSessionId, name: title })
  }

  async archiveSession(nativeSessionId, archived, { targetId = 'local' } = {}) {
    const conn = await this._ensureConnection(targetId)
    await conn.rpc.request(archived ? 'thread/archive' : 'thread/unarchive', { threadId: nativeSessionId })
  }

  _buildUserInput(input = {}) {
    const items = []
    const refs = Array.isArray(input.references) ? input.references : []
    let text = String(input.text || '')
    if (refs.length) {
      const refPrefix = refs.map((r) => `@${r.path || r}`).join(' ')
      text = text ? `${refPrefix}\n\n${text}` : refPrefix
    }
    if (text) items.push({ type: 'text', text })
    for (const att of Array.isArray(input.attachments) ? input.attachments : []) {
      const isImg = Boolean(att.isImage || att.kind === 'image')
      if (isImg && att.path) {
        items.push({ type: 'localImage', path: att.path })
      } else if (isImg && att.url) {
        items.push({ type: 'image', url: att.url })
      } else if (att.path) {
        items.push({ type: 'text', text: `[Attached file: ${att.path}]` })
      }
    }
    if (!items.length) throw new Error('消息内容不能为空')
    return items
  }

  async sendPrompt(nativeSessionId, input, opts = {}) {
    const targetId = opts.targetId || 'local'
    const conn = await this._ensureConnection(targetId)
    await this._ensureThreadResumed(conn, targetId, nativeSessionId)

    const tKey = this._threadKey(targetId, nativeSessionId)
    const state = this.threadState.get(tKey) || {}
    const permRes = resolveUnifiedPermissionPatch(
      { permissionProfile: opts.permissionProfile, mode: opts.mode, sandbox: opts.sandbox },
      state.permissionProfile || 'default',
    )
    const nativePerm = permRes.changed ? toNativePermission('codex', permRes.profile) : null
    const model = opts.model || state.model || undefined
    const effort = opts.effort || state.effort || undefined
    const approvalPolicy = nativePerm?.approvalPolicy || opts.mode || state.approvalPolicy || undefined

    const userInput = this._buildUserInput(input)
    const res = await conn.rpc.request('turn/start', {
      threadId: nativeSessionId,
      input: userInput,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(approvalPolicy ? { approvalPolicy } : {}),
    })
    const turnId = res?.turn?.id || `turn-${Date.now()}`
    this.threadState.set(tKey, {
      ...state,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(nativePerm
        ? {
            permissionProfile: nativePerm.profile,
            approvalPolicy: nativePerm.approvalPolicy,
            sandbox: nativePerm.sandbox,
          }
        : {}),
      activeTurnId: turnId,
    })
    return { turnId }
  }

  async interrupt(nativeSessionId, { targetId = 'local' } = {}) {
    const conn = await this._ensureConnection(targetId)
    const state = this.threadState.get(this._threadKey(targetId, nativeSessionId))
    const turnId = state?.activeTurnId
    if (!turnId) return
    await conn.rpc.request('turn/interrupt', { threadId: nativeSessionId, turnId })
  }

  async steer(nativeSessionId, input, { targetId = 'local' } = {}) {
    const conn = await this._ensureConnection(targetId)
    const state = this.threadState.get(this._threadKey(targetId, nativeSessionId))
    if (!state?.activeTurnId) throw new Error('当前没有运行中的 Turn，无法执行 Steer')
    await conn.rpc.request('turn/steer', {
      threadId: nativeSessionId,
      expectedTurnId: state.activeTurnId,
      input: this._buildUserInput(input),
    })
  }

  getDiagnostics() {
    const conns = {}
    for (const [tid, c] of this.connections.entries()) {
      conns[tid] = {
        ready: Boolean(c.ready),
        binary: c.binaryUsed || '',
        pid: c.proc?.transportInfo?.pid || null,
        mcpBridgeInjected: Boolean(c.mcpBridgeInjected),
        loadedThreadCount: c.loadedThreads?.size || 0,
        stderrTail: c.rpc?.stderrLines?.slice(-15) || [],
      }
    }
    return {
      resolvedLocalBinary: this.resolvedLocalBinary,
      localVersion: this.localVersion,
      connections: conns,
      pendingServerRequests: this.pendingServerRequests.size,
    }
  }
}

export function apply(ctx, config = {}) {
  const provider = new CodexProvider(config)
  ctx.effect(() => ctx.agentHub.registerProvider(provider))
}
