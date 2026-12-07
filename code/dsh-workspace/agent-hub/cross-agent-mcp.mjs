#!/usr/bin/env node
/**
 * Unified Agent Workspace — Zero-Dependency Cross-Agent MCP Stdio Server
 *
 * Implements MCP JSON-RPC 2.0 over stdio (newline-delimited JSON per MCP
 * 2024-11-05 / 2025-03-26, with automatic fallback for Content-Length framing).
 *
 * Writes ONLY JSON-RPC frames to stdout; all diagnostics go to stderr.
 * Connects strictly to the local loopback CompanionServer discovered via env
 * or `companion-runtime.json`.
 */

import { existsSync, realpathSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const WORKTREE_ROOT = resolve(__dirname, '../../..')

const SERVER_INFO = Object.freeze({
  name: 'uaw-cross-agent-bridge',
  version: '1.0.0',
})

const SUPPORTED_PROTOCOLS = new Set(['2025-03-26', '2024-11-05', '2024-10-07'])
const DEFAULT_PROTOCOL_VERSION = '2024-11-05'

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'uaw_list_agents',
    description:
      'List connected Unified Agent Workspace providers (codex, antigravity, chatgpt-web), including live availability status, models, and capabilities.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'uaw_consult_agent',
    description:
      'Consult another UAW agent provider (antigravity, codex, or chatgpt-web) for prompt optimization, second opinion, code review, or architecture feedback. Passing target_provider: "chatgpt-web" sends the prompt directly through the user\'s open Chrome ChatGPT Web tab via the bidirectional companion extension bridge. Enforces single-hop recursion depth (depth=1) so the target agent cannot recurse. Can optionally attach synced ChatGPT Web conversations as reference context.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        target_provider: {
          type: 'string',
          enum: ['antigravity', 'codex', 'chatgpt-web'],
          description:
            'Target agent provider to consult ("antigravity", "codex", or "chatgpt-web" to consult the user\'s open ChatGPT Web tab directly).',
        },
        prompt: {
          type: 'string',
          description: 'Draft prompt, question, code snippet, or plan to send to the consultant agent.',
        },
        purpose: {
          type: 'string',
          enum: ['optimize_prompt', 'second_opinion', 'code_review', 'architecture'],
          default: 'optimize_prompt',
          description: 'Consultation purpose.',
        },
        model: {
          type: 'string',
          description: 'Optional target model override.',
        },
        effort: {
          type: 'string',
          description: 'Optional reasoning effort override.',
        },
        cwd: {
          type: 'string',
          description: 'Optional workspace directory path for context.',
        },
        reference_chatgpt_ids: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional synced ChatGPT Web conversation IDs or full UAW sessionKeys to include as reference context.',
        },
      },
      required: ['target_provider', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'uaw_search_chatgpt_sessions',
    description:
      'Search synced ChatGPT Web conversations stored in Unified Agent Workspace by keyword, or list the most recent synced conversations when query is omitted.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query matching title, URL, or message text. Leave empty to list recent sessions.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 10,
          description: 'Maximum number of conversations to return (default 10).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'uaw_read_chatgpt_session',
    description:
      'Read the Markdown conversation transcript of a synced ChatGPT Web session by conversation ID or sessionKey so you can inspect its refined prompt/plan and continue execution.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Synced ChatGPT conversation ID (e.g. "67a1...") or full UAW sessionKey ("chatgpt-web:local:...").',
        },
        max_chars: {
          type: 'integer',
          minimum: 500,
          maximum: 200000,
          default: 32000,
          description: 'Maximum transcript characters to return (default 32000).',
        },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'uaw_workspace_list',
    description:
      'List all active UAW domain workspaces (library, personal, mail) and their native actions/parameter schemas so you can interact directly with the workspace UI instead of only replying in chat.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Optional workspace filter ("library", "personal", or "mail").',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'uaw_workspace_context',
    description:
      'Fetch live structured workspace context (e.g. current clip basket items, active journal/notes document, paper metadata, meeting transcript stats, daily news report, survey, personal snapshot, or active mail thread).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Target workspace id ("library", "personal", or "mail").',
        },
        module: {
          type: 'string',
          description: 'Optional workspace module (e.g. "clip", "journal", "notes", "meeting", "paper", "survey", "news", "add", "organize", "catalog", "personal", "mail-thread", "mail-global").',
        },
        entity_id: {
          type: 'string',
          description: 'Optional active entity ID (basketId, docId, paperId, meetingId, surveyId, threadId, etc.).',
        },
        session_id: {
          type: 'string',
          description: 'Optional workspace chat session ID.',
        },
      },
      required: ['workspace'],
      additionalProperties: false,
    },
  },
  {
    name: 'uaw_workspace_action',
    description:
      'Execute a native workspace action (e.g. clip.propose, clip.save_note, notes.create, notes.propose, journal.create, journal.propose, meeting.propose, meeting.update_meta, paper.propose_note, paper.insight, survey.publish, survey.export_note, news.save_to_note, news.add_to_queue, queue.add, personal capture/propose, mail create_draft/propose_triage/extract_to_note) so results sync immediately into the workspace GUI.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Target workspace id ("library", "personal", or "mail").',
        },
        action: {
          type: 'string',
          description: 'Action name listed in workspace context or uaw_workspace_list.',
        },
        args: {
          type: 'object',
          description: 'JSON argument object for the action.',
        },
        session_id: {
          type: 'string',
          description: 'Optional workspace chat session ID (from <workspace_context> when available).',
        },
      },
      required: ['workspace', 'action'],
      additionalProperties: false,
    },
  },
])

function logDiag(message) {
  try {
    process.stderr.write(`[uaw-cross-agent-mcp] ${message}\n`)
  } catch {
    // ignore stderr write failures
  }
}

function normalizeBaseUrl(rawUrl) {
  return String(rawUrl || '').trim().replace(/\/+$/, '')
}

function isPidAlive(pid) {
  const num = Number(pid)
  if (!Number.isInteger(num) || num <= 0) return null
  try {
    process.kill(num, 0)
    return true
  } catch (err) {
    if (err && err.code === 'EPERM') return true
    return false
  }
}

async function readRuntimeCandidate(filePath, priority) {
  try {
    const [raw, info] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)])
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const url = normalizeBaseUrl(
      parsed.url || (parsed.port ? `http://127.0.0.1:${parsed.port}` : ''),
    )
    const token = String(parsed.token || '').trim()
    if (!url || !token) return null
    const alive = isPidAlive(parsed.pid)
    const updatedMs = Date.parse(parsed.updatedAt || '') || info.mtimeMs || 0
    return {
      url,
      token,
      pid: parsed.pid || null,
      alive,
      updatedMs,
      priority,
      source: filePath,
    }
  } catch {
    return null
  }
}

export async function discoverCompanionConnection(env = process.env, options = {}) {
  const envUrl = normalizeBaseUrl(env.UAW_BRIDGE_URL)
  const envToken = String(env.UAW_BRIDGE_TOKEN || '').trim()
  if (envUrl && envToken) {
    return { url: envUrl, token: envToken, source: 'env' }
  }

  const worktreeRoot = options.worktreeRoot || WORKTREE_ROOT
  const homeDir = options.homeDir || homedir()

  const candidateSpecs = []
  const seen = new Set()
  const addCandidate = (filePath, priority) => {
    if (!filePath) return
    const resolved = resolve(filePath)
    if (seen.has(resolved)) return
    seen.add(resolved)
    candidateSpecs.push({ filePath: resolved, priority })
  }

  // Priority 1: explicit UAW_RUNTIME_FILE
  if (env.UAW_RUNTIME_FILE) {
    addCandidate(env.UAW_RUNTIME_FILE, 1)
  }

  // Priority 2: explicit UAW_DATA_DIR or DSH_HOME
  if (env.UAW_DATA_DIR) {
    addCandidate(join(env.UAW_DATA_DIR, 'companion-runtime.json'), 2)
  }
  if (env.DSH_HOME) {
    addCandidate(join(env.DSH_HOME, 'uaw', 'companion-runtime.json'), 2)
    addCandidate(join(env.DSH_HOME, 'harness', 'uaw', 'companion-runtime.json'), 2)
  }

  // Priority 3: known default worktree & user runtime locations
  addCandidate(join(worktreeRoot, 'data', 'runtime', 'dsh-journal-3083', 'harness', 'uaw', 'companion-runtime.json'), 3)
  addCandidate(join(worktreeRoot, 'data', 'runtime', 'dsh-journal-3083', 'uaw', 'companion-runtime.json'), 3)
  addCandidate(join(worktreeRoot, 'data', 'runtime', 'dsh-library', 'harness', 'uaw', 'companion-runtime.json'), 3)
  addCandidate(join(worktreeRoot, 'data', 'runtime', 'dsh-library', 'uaw', 'companion-runtime.json'), 3)
  addCandidate(join(worktreeRoot, 'data', 'runtime', 'uaw', 'companion-runtime.json'), 3)
  addCandidate(join(homeDir, '.dsh', 'uaw', 'companion-runtime.json'), 3)

  // Scan `<worktree>/data/runtime/dsh-*/(harness/)?uaw/companion-runtime.json`
  const runtimeDir = join(worktreeRoot, 'data', 'runtime')
  if (existsSync(runtimeDir)) {
    try {
      const entries = await readdir(runtimeDir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isDirectory() && (entry.name.startsWith('dsh-journal-') || entry.name.startsWith('dsh-library'))) {
          addCandidate(join(runtimeDir, entry.name, 'harness', 'uaw', 'companion-runtime.json'), 3)
          addCandidate(join(runtimeDir, entry.name, 'uaw', 'companion-runtime.json'), 3)
        }
      }
    } catch {
      // ignore scan errors
    }
  }

  const loaded = []
  for (const spec of candidateSpecs) {
    const candidate = await readRuntimeCandidate(spec.filePath, spec.priority)
    if (candidate) {
      if (spec.priority === 1) {
        return { url: candidate.url, token: candidate.token, source: candidate.source }
      }
      loaded.push(candidate)
    }
  }

  if (loaded.length === 0) {
    throw new Error(
      'Unable to locate a running UAW Companion Bridge. Start UAW (e.g. launch.py) or set UAW_BRIDGE_URL and UAW_BRIDGE_TOKEN.',
    )
  }

  loaded.sort((a, b) => {
    const aliveRank = (v) => (v === true ? 2 : v === null ? 1 : 0)
    const ar = aliveRank(a.alive)
    const br = aliveRank(b.alive)
    if (ar !== br) return br - ar
    if (a.priority !== b.priority) return a.priority - b.priority
    return b.updatedMs - a.updatedMs
  })

  const best = loaded[0]
  return { url: best.url, token: best.token, source: best.source }
}

async function companionRequest(pathAndQuery, options = {}, env = process.env) {
  const conn = await discoverCompanionConnection(env, options.discoveryOptions)
  const method = options.method || 'GET'
  const timeoutMs = options.timeoutMs || 15_000
  const headers = {
    Authorization: `Bearer ${conn.token}`,
    Accept: 'application/json',
  }
  let body
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(options.body)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let res
  try {
    res = await fetch(`${conn.url}${pathAndQuery}`, {
      method,
      headers,
      body,
      signal: controller.signal,
    })
  } catch (err) {
    const isAbort = err && err.name === 'AbortError'
    throw new Error(
      isAbort
        ? `UAW Companion Bridge timed out after ${timeoutMs}ms (${method} ${pathAndQuery})`
        : `Failed to reach UAW Companion Bridge at ${conn.url}: ${err && err.message ? err.message : String(err)}`,
    )
  } finally {
    clearTimeout(timer)
  }

  const text = await res.text()
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : {}
  } catch {
    parsed = null
  }

  if (!res.ok) {
    const errMsg = (parsed && parsed.error) || text || `HTTP ${res.status}`
    throw new Error(`UAW Companion Bridge returned HTTP ${res.status}: ${errMsg}`)
  }

  return parsed ?? {}
}

function normalizeChatGptSessionKey(rawId) {
  const id = String(rawId || '').trim()
  if (!id) return ''
  const parts = id.split(':')
  if (parts.length >= 3 && parts[0] && parts[1]) {
    return id
  }
  return `chatgpt-web:local:${id}`
}

function formatAgentsOutput(data) {
  const providers = Array.isArray(data.providers) ? data.providers : []
  if (providers.length === 0) {
    return 'No providers currently registered in Unified Agent Workspace.'
  }

  const lines = ['Connected Unified Agent Workspace Providers:', '']
  for (const p of providers) {
    const models = Array.isArray(p.models)
      ? p.models.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean)
      : []
    const modeTag = p.readOnly ? 'read-only' : 'runnable'
    lines.push(`- ${p.id} (${p.name || p.id}) [${p.state || 'unknown'} | ${modeTag}]`)
    if (p.detail) lines.push(`  Detail: ${p.detail}`)
    if (models.length) lines.push(`  Models: ${models.slice(0, 8).join(', ')}`)
  }
  lines.push('', 'JSON:', JSON.stringify({ providers }, null, 2))
  return lines.join('\n')
}

function formatConsultOutput(data, targetProvider, purpose) {
  const record = data && typeof data.record === 'object' && data.record ? data.record : data || {}
  const lines = [
    `Cross-Agent Consultation Result (${record.targetProviderId || targetProvider})`,
    `- Purpose: ${record.purpose || purpose}`,
  ]
  if (record.targetModel || record.model) {
    lines.push(`- Model: ${record.targetModel || record.model}`)
  }
  if (typeof record.durationMs === 'number') {
    lines.push(`- Duration: ${record.durationMs}ms`)
  }
  if (record.status) {
    lines.push(`- Status: ${record.status}`)
  }
  lines.push('')

  if (record.optimizedPrompt) {
    lines.push('## Optimized Prompt', '', record.optimizedPrompt, '')
  }
  if (record.rationale) {
    lines.push('## Rationale', '', record.rationale, '')
  }
  if (record.response && record.response !== record.optimizedPrompt) {
    lines.push('## Full Response', '', record.response, '')
  }
  if (!record.optimizedPrompt && !record.response && record.error) {
    lines.push('## Error', '', record.error, '')
  }
  return lines.join('\n').trim()
}

function formatSearchOutput(data, query) {
  const sessions = Array.isArray(data.sessions) ? data.sessions : []
  if (sessions.length === 0) {
    return query
      ? `No synced ChatGPT Web conversations matched query: "${query}".`
      : 'No synced ChatGPT Web conversations found. Sync one with the Chrome companion extension or Settings -> 协作与扩展.'
  }

  const lines = [
    query
      ? `Found ${sessions.length} synced ChatGPT Web conversation(s) matching "${query}":`
      : `Recent ${sessions.length} synced ChatGPT Web conversation(s):`,
    '',
  ]
  for (let i = 0; i < sessions.length; i += 1) {
    const s = sessions[i]
    const id = s.conversationId || s.nativeSessionId || s.id || ''
    lines.push(`${i + 1}. ${s.title || 'Untitled'}`)
    lines.push(`   - session_id: ${id}${s.sessionKey ? ` (sessionKey: ${s.sessionKey})` : ''}`)
    if (s.model) lines.push(`   - model: ${s.model}`)
    if (typeof s.messageCount === 'number') lines.push(`   - messages: ${s.messageCount}`)
    if (s.updatedAt) lines.push(`   - updatedAt: ${s.updatedAt}`)
    if (s.url || s.externalUrl) lines.push(`   - url: ${s.url || s.externalUrl}`)
    if (s.preview) lines.push(`   - preview: ${s.preview}`)
  }
  lines.push('', 'JSON:', JSON.stringify({ sessions }, null, 2))
  return lines.join('\n')
}

function renderSessionTranscript(session, maxChars) {
  if (!session || typeof session !== 'object') {
    return 'Session not found.'
  }

  let full = ''
  if (typeof session.markdown === 'string' && session.markdown.trim()) {
    const md = session.markdown.trim()
    if (md.startsWith('# ')) {
      full = md
    } else {
      const header = [`# ${session.title || 'ChatGPT Web Conversation'}`]
      if (session.conversationId || session.nativeSessionId || session.id) {
        header.push(`- session_id: ${session.conversationId || session.nativeSessionId || session.id}`)
      }
      if (session.url || session.externalUrl) header.push(`- url: ${session.url || session.externalUrl}`)
      if (session.model) header.push(`- model: ${session.model}`)
      full = `${header.join('\n')}\n\n${md}`
    }
  } else {
    const header = [
      `# ${session.title || 'ChatGPT Web Conversation'}`,
      `- session_id: ${session.conversationId || session.nativeSessionId || session.id || ''}`,
    ]
    if (session.sessionKey) header.push(`- sessionKey: ${session.sessionKey}`)
    if (session.url || session.externalUrl) header.push(`- url: ${session.url || session.externalUrl}`)
    if (session.model) header.push(`- model: ${session.model}`)
    if (session.updatedAt || session.syncedAt) {
      header.push(`- updatedAt: ${session.updatedAt || session.syncedAt}`)
    }

    let body = ''
    if (Array.isArray(session.messages) && session.messages.length > 0) {
      body = session.messages
        .map((m) => {
          const label = m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : String(m.role || 'Message')
          const content = String(m.content ?? m.text ?? '').trim()
          return `## ${label}\n\n${content}`
        })
        .join('\n\n')
    } else if (Array.isArray(session.turns) && session.turns.length > 0) {
      const blocks = []
      for (const turn of session.turns) {
        for (const item of turn.items || []) {
          if (item.type === 'user_message') {
            blocks.push(`## User\n\n${String(item.text || '').trim()}`)
          } else if (item.type === 'assistant_message') {
            blocks.push(`## Assistant\n\n${String(item.text || '').trim()}`)
          }
        }
      }
      body = blocks.join('\n\n')
    }
    full = `${header.join('\n')}\n\n${body}`.trim()
  }

  if (typeof maxChars === 'number' && maxChars > 0 && full.length > maxChars) {
    full = `${full.slice(0, maxChars)}\n\n[Truncated at ${maxChars} characters]`
  }
  return full
}

async function executeToolCall(name, args = {}, env = process.env, discoveryOptions = undefined) {
  switch (name) {
    case 'uaw_list_agents': {
      const data = await companionRequest('/companion/agents', { method: 'GET', discoveryOptions }, env)
      return { content: [{ type: 'text', text: formatAgentsOutput(data) }] }
    }

    case 'uaw_consult_agent': {
      const targetProvider = String(args.target_provider || '').trim()
      const prompt = String(args.prompt || '').trim()
      if (!targetProvider || !['antigravity', 'codex', 'chatgpt-web'].includes(targetProvider)) {
        throw Object.assign(
          new Error('Invalid target_provider: expected "antigravity", "codex", or "chatgpt-web"'),
          { rpcCode: -32602 },
        )
      }
      if (!prompt) {
        throw Object.assign(new Error('Missing required parameter: prompt'), { rpcCode: -32602 })
      }
      const purpose = args.purpose || 'optimize_prompt'
      const refIds = Array.isArray(args.reference_chatgpt_ids)
        ? args.reference_chatgpt_ids.map((id) => String(id || '').trim()).filter(Boolean)
        : []
      const referenceSessionKeys = refIds.map(normalizeChatGptSessionKey).filter(Boolean)

      const payload = {
        targetProviderId: targetProvider,
        prompt,
        purpose,
        model: args.model || undefined,
        effort: args.effort || undefined,
        cwd: args.cwd || undefined,
        sourceProviderId: env.UAW_SOURCE_PROVIDER || 'mcp',
        referenceSessionKeys,
        referenceChatgptIds: refIds.length ? refIds : undefined,
        depth: 1,
      }

      const data = await companionRequest(
        '/companion/consult',
        { method: 'POST', body: payload, timeoutMs: 185_000, discoveryOptions },
        env,
      )
      return { content: [{ type: 'text', text: formatConsultOutput(data, targetProvider, purpose) }] }
    }

    case 'uaw_search_chatgpt_sessions': {
      const query = String(args.query || '').trim()
      const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(50, args.limit)) : 10
      const params = new URLSearchParams()
      if (query) params.set('q', query)
      params.set('limit', String(limit))
      const data = await companionRequest(
        `/companion/chatgpt/search?${params.toString()}`,
        { method: 'GET', discoveryOptions },
        env,
      )
      return { content: [{ type: 'text', text: formatSearchOutput(data, query) }] }
    }

    case 'uaw_read_chatgpt_session': {
      const sessionId = String(args.session_id || '').trim()
      if (!sessionId) {
        throw Object.assign(new Error('Missing required parameter: session_id'), { rpcCode: -32602 })
      }
      const maxChars = Number.isInteger(args.max_chars)
        ? Math.max(500, Math.min(200_000, args.max_chars))
        : 32_000
      const params = new URLSearchParams({
        id: sessionId,
        maxChars: String(maxChars),
      })
      const data = await companionRequest(
        `/companion/chatgpt/session?${params.toString()}`,
        { method: 'GET', discoveryOptions },
        env,
      )
      const session = data.session || data
      return { content: [{ type: 'text', text: renderSessionTranscript(session, maxChars) }] }
    }

    case 'uaw_workspace_list': {
      const data = await companionRequest('/companion/workspaces', { method: 'GET', discoveryOptions }, env)
      const filter = String(args.workspace || '').trim().toLowerCase()
      const all = Array.isArray(data.workspaces) ? data.workspaces : []
      const rows = filter ? all.filter((w) => w.workspace === filter) : all
      return {
        content: [{ type: 'text', text: JSON.stringify({ workspaces: rows }, null, 2) }],
      }
    }

    case 'uaw_workspace_context': {
      const workspace = String(args.workspace || '').trim().toLowerCase()
      if (!workspace) {
        throw Object.assign(new Error('Missing required parameter: workspace'), { rpcCode: -32602 })
      }
      const data = await companionRequest(
        '/companion/workspaces/context',
        {
          method: 'POST',
          body: {
            workspace,
            module: String(args.module || '').trim(),
            entityId: String(args.entity_id || '').trim(),
            sessionId: String(args.session_id || '').trim(),
          },
          discoveryOptions,
        },
        env,
      )
      return {
        content: [{ type: 'text', text: JSON.stringify(data.context ?? null, null, 2) }],
      }
    }

    case 'uaw_workspace_action': {
      const workspace = String(args.workspace || '').trim().toLowerCase()
      const action = String(args.action || '').trim()
      if (!workspace || !action) {
        throw Object.assign(new Error('Missing required parameters: workspace and action'), { rpcCode: -32602 })
      }
      const data = await companionRequest(
        '/companion/workspaces/action',
        {
          method: 'POST',
          body: {
            workspace,
            action,
            args: args.args && typeof args.args === 'object' ? args.args : {},
            sessionId: String(args.session_id || '').trim(),
          },
          timeoutMs: 60_000,
          discoveryOptions,
        },
        env,
      )
      return {
        content: [{ type: 'text', text: JSON.stringify(data.result ?? data, null, 2) }],
      }
    }

    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32602 })
  }
}

export async function handleJsonRpcMessage(message, options = {}) {
  const env = options.env || process.env
  const discoveryOptions = options.discoveryOptions

  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
    return {
      jsonrpc: '2.0',
      id: message && message.id !== undefined ? message.id : null,
      error: { code: -32600, message: 'Invalid Request' },
    }
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined
  const id = hasId ? message.id : null
  const method = String(message.method || '')
  const params = message.params && typeof message.params === 'object' ? message.params : {}

  // Notifications carry no `id` and MUST NOT receive a JSON-RPC response.
  if (!hasId) {
    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null
    }
    return null
  }

  try {
    switch (method) {
      case 'initialize': {
        const requested = String(params.protocolVersion || '').trim()
        const protocolVersion = SUPPORTED_PROTOCOLS.has(requested)
          ? requested
          : DEFAULT_PROTOCOL_VERSION
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: SERVER_INFO,
            instructions:
              'Unified Agent Workspace Cross-Agent & Workspace Bridge. Inspect providers via uaw_list_agents, interact natively with Library / Personal Manager / Mail workspaces via uaw_workspace_list, uaw_workspace_context, and uaw_workspace_action, search/read synced ChatGPT Web conversations via uaw_search_chatgpt_sessions and uaw_read_chatgpt_session, and consult another provider (single-hop max depth 1) via uaw_consult_agent.',
          },
        }
      }

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }

      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: TOOL_DEFINITIONS },
        }

      case 'tools/call': {
        const toolName = String(params.name || '').trim()
        const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
        if (!toolName) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Missing required parameter: name' },
          }
        }
        try {
          const result = await executeToolCall(toolName, toolArgs, env, discoveryOptions)
          return { jsonrpc: '2.0', id, result }
        } catch (err) {
          if (err && typeof err.rpcCode === 'number') {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: err.rpcCode, message: err.message || String(err) },
            }
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: err && err.message ? err.message : String(err) }],
            },
          }
        }
      }

      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        }
    }
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err && err.message ? err.message : String(err) },
    }
  }
}

export function startStdioServer(input = process.stdin, output = process.stdout, options = {}) {
  let buffer = Buffer.alloc(0)
  let framingMode = 'newline' // 'newline' | 'content-length'
  let pendingWork = 0
  let stdinEnded = false

  function writeFrame(payload) {
    const json = JSON.stringify(payload)
    if (framingMode === 'content-length') {
      const byteLength = Buffer.byteLength(json, 'utf8')
      output.write(`Content-Length: ${byteLength}\r\n\r\n${json}`)
    } else {
      output.write(`${json}\n`)
    }
  }

  function dispatchRawJson(rawText) {
    let parsed
    try {
      parsed = JSON.parse(rawText)
    } catch (err) {
      logDiag(`JSON parse error: ${err && err.message ? err.message : String(err)}`)
      writeFrame({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })
      return
    }

    pendingWork += 1
    void handleJsonRpcMessage(parsed, options)
      .then((response) => {
        if (response) writeFrame(response)
      })
      .catch((err) => {
        logDiag(`Unhandled dispatch error: ${err && err.message ? err.message : String(err)}`)
      })
      .finally(() => {
        pendingWork -= 1
        if (stdinEnded && pendingWork === 0 && typeof options.onIdleEnd === 'function') {
          options.onIdleEnd()
        }
      })
  }

  function trimLeadingNewlines() {
    let offset = 0
    while (offset < buffer.length && (buffer[offset] === 0x0d || buffer[offset] === 0x0a)) {
      offset += 1
    }
    if (offset > 0) buffer = buffer.subarray(offset)
  }

  function drainBuffer(flushFinalLine = false) {
    while (buffer.length > 0) {
      trimLeadingNewlines()
      if (buffer.length === 0) break

      // Detect Content-Length header framing
      const headPreview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii')
      if (/^content-length\s*:/i.test(headPreview)) {
        let sepIdx = buffer.indexOf('\r\n\r\n')
        let sepLen = 4
        if (sepIdx === -1) {
          sepIdx = buffer.indexOf('\n\n')
          sepLen = 2
        }
        if (sepIdx === -1) break

        const headerText = buffer.subarray(0, sepIdx).toString('ascii')
        const lenMatch = headerText.match(/content-length\s*:\s*(\d+)/i)
        if (!lenMatch) {
          buffer = buffer.subarray(sepIdx + sepLen)
          continue
        }
        const bodyLen = Number.parseInt(lenMatch[1], 10)
        const totalNeeded = sepIdx + sepLen + bodyLen
        if (buffer.length < totalNeeded) break

        framingMode = 'content-length'
        const bodyStr = buffer.subarray(sepIdx + sepLen, totalNeeded).toString('utf8')
        buffer = buffer.subarray(totalNeeded)
        dispatchRawJson(bodyStr)
        continue
      }

      // Standard MCP stdio newline-delimited JSON
      const nlIdx = buffer.indexOf(0x0a)
      if (nlIdx === -1) {
        if (flushFinalLine) {
          const line = buffer.toString('utf8').trim()
          buffer = Buffer.alloc(0)
          if (line) dispatchRawJson(line)
        }
        break
      }

      const line = buffer.subarray(0, nlIdx).toString('utf8').trim()
      buffer = buffer.subarray(nlIdx + 1)
      if (line) {
        dispatchRawJson(line)
      }
    }
  }

  input.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    buffer = buffer.length ? Buffer.concat([buffer, buf]) : buf
    drainBuffer(false)
  })

  input.on('end', () => {
    drainBuffer(true)
    stdinEnded = true
    if (pendingWork === 0 && typeof options.onIdleEnd === 'function') {
      options.onIdleEnd()
    }
  })

  input.on('error', (err) => {
    logDiag(`stdin error: ${err && err.message ? err.message : String(err)}`)
  })
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href
  }
}

if (isMainModule()) {
  startStdioServer(process.stdin, process.stdout)
}
