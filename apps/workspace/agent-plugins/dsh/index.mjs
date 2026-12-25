/**
 * Cordis Plugin: `unified-agent-dsh`
 *
 * Registers DeepSeek Harness's in-process native Agent (`ctx.sessionController`,
 * `ctx.sessions`, `ctx.agents`, `ctx.llm`, `ctx.permissionPresets`, `ctx.commands`)
 * as a first-class Runtime Provider (`id: 'dsh'`) inside `ctx.agentHub`.
 *
 * Design invariants (see docs/AGENT_BASE_WORKSPACE_SPEC.md):
 * - Zero patching of `code/deepseek-harness/`.
 * - Exact `sessionId` preservation so all domain Cordis tools (`library_*`,
 *   `personal_manager`, `siling_mail`) and `ctx.systemPrompt.context` entries
 *   continue to work natively without regression.
 * - Normalizes DSH live streaming (`agent/assistant-stream` + `session/event`)
 *   and persisted history (`ctx.sessionQuery.observeSession`) into UAW's 10
 *   standard timeline item types with zero duplicate assistant bubbles.
 * - Unifies DSH models, reasoning efforts, sandboxes, approval policies, and
 *   `/plan` mode under UAW's single `ModelEffortPicker` + `PermissionPicker`.
 */

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { inferWorkspaceOrigin, normalizeTurn } from '../../agent-hub/contract.mjs'
import {
  applyUnifiedPermissionToConfig,
  DSH_AUTO_EDIT_TOOLS,
  inferUnifiedPermissionProfile,
  normalizeUnifiedPermissionProfile,
  resolveUnifiedPermissionPatch,
  toNativePermission,
} from '../../agent-hub/permissions.mjs'

export const name = 'unified-agent-dsh'
export const inject = [
  'agentHub',
  'sessions',
  'agents',
  'sessionController',
  'sessionQuery',
  'sessionProjections',
  'workspaceRegistry',
  'llm',
  'agentDefaultModel',
  'permissionPresets',
  'commands',
]

const MODEL_SEP = '::'

export function encodeDshModelId(provider, model) {
  const p = String(provider || '').trim()
  const m = String(model || '').trim()
  if (!m) return ''
  return p ? `${p}${MODEL_SEP}${m}` : m
}

export function decodeDshModelId(composite, fallbackProvider = '') {
  const raw = String(composite || '').trim()
  if (!raw) return { provider: fallbackProvider, model: '' }
  const idx = raw.indexOf(MODEL_SEP)
  if (idx > 0) {
    return {
      provider: raw.slice(0, idx),
      model: raw.slice(idx + MODEL_SEP.length),
    }
  }
  return { provider: fallbackProvider, model: raw }
}

function isoFromMs(ms) {
  if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
    return new Date(ms).toISOString()
  }
  if (typeof ms === 'string' && ms.trim()) return ms
  return null
}

function safeJsonParse(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return { raw }
  }
}

function extractTextFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join('\n')
}

function extractReasoningFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'reasoning' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join('\n')
}

export function buildDshImageAssetUrl(attachment) {
  if (!attachment || typeof attachment !== 'object') return ''
  const attachmentId = String(attachment.attachmentId || '').trim()
  const mediaType = String(attachment.mediaType || '').trim()
  const bytes = Number(attachment.bytes)
  const width = Number(attachment.width)
  const height = Number(attachment.height)
  if (
    !/^sha256:[a-f0-9]{64}$/.test(attachmentId) ||
    !/^image\/(png|jpeg|webp|gif)$/.test(mediaType) ||
    !Number.isInteger(bytes) ||
    bytes <= 0 ||
    !Number.isInteger(width) ||
    width <= 0 ||
    !Number.isInteger(height) ||
    height <= 0
  ) {
    return ''
  }
  const params = new URLSearchParams({
    source: 'dsh',
    attachmentId,
    mediaType,
    bytes: String(bytes),
    width: String(width),
    height: String(height),
  })
  if (attachment.name) params.set('name', String(attachment.name))
  return `api/uaw.asset?${params.toString()}`
}

function normalizeDshImageMime(att) {
  let mime = String(att?.mimeType || att?.mediaType || '').split(';')[0].trim().toLowerCase()
  if (mime === 'image/jpg') mime = 'image/jpeg'
  if (!mime && (att?.isImage || att?.kind === 'image')) {
    const ref = String(att?.name || att?.path || '').toLowerCase()
    if (ref.endsWith('.png')) mime = 'image/png'
    else if (ref.endsWith('.jpg') || ref.endsWith('.jpeg')) mime = 'image/jpeg'
    else if (ref.endsWith('.webp')) mime = 'image/webp'
    else if (ref.endsWith('.gif')) mime = 'image/gif'
  }
  return mime
}

function extractAttachmentsFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return []
  const out = []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'image' && b.attachment) {
      const assetUrl = buildDshImageAssetUrl(b.attachment)
      out.push({
        ...(b.attachment.attachmentId ? { id: String(b.attachment.attachmentId) } : {}),
        kind: 'image',
        isImage: true,
        name: b.attachment.name || 'image',
        mimeType: b.attachment.mediaType || 'image/png',
        ...(typeof b.attachment.bytes === 'number' ? { size: b.attachment.bytes } : {}),
        ...(typeof b.attachment.width === 'number' ? { width: b.attachment.width } : {}),
        ...(typeof b.attachment.height === 'number' ? { height: b.attachment.height } : {}),
        ...(assetUrl ? { assetUrl } : {}),
      })
    } else if (b.type === 'image' && typeof b.data === 'string' && b.data) {
      const mime = String(b.mediaType || b.mimeType || 'image/png').trim() || 'image/png'
      out.push({
        kind: 'image',
        isImage: true,
        name: b.name || 'image',
        mimeType: mime,
        dataUrl: b.data.startsWith('data:') ? b.data : `data:${mime};base64,${b.data}`,
      })
    } else if (b.type === 'file' && b.attachment) {
      out.push({
        ...(b.attachment.attachmentId ? { id: String(b.attachment.attachmentId) } : {}),
        kind: 'file',
        isImage: false,
        name: b.attachment.name || b.attachment.path || 'file',
        path: b.attachment.path || '',
      })
    }
  }
  return out
}

function buildUnifiedDiff(path, oldText, newText) {
  if (oldText == null && newText == null) return ''
  const oldLines = oldText == null ? [] : String(oldText).split('\n')
  const newLines = newText == null ? [] : String(newText).split('\n')
  const out = [`--- a/${path}`, `+++ b/${path}`, `@@ -1,${oldLines.length} +1,${newLines.length} @@`]
  for (const line of oldLines.slice(0, 120)) out.push(`-${line}`)
  for (const line of newLines.slice(0, 120)) out.push(`+${line}`)
  return out.join('\n')
}

function parseBashExitCode(text, isError) {
  const m = String(text || '').match(/\[exit code:\s*(-?\d+)\]\s*$/i)
  if (m) return Number(m[1])
  if (/\[killed by signal:|\[timed out/i.test(String(text || ''))) return 1
  return isError ? 1 : 0
}

/**
 * Normalize a DSH `tool/call` (+ optional `tool/result`) into a standard UAW timeline item.
 */
export function normalizeDshToolItem(call, result = null) {
  const id = String(call?.callId || result?.message?.toolCallId || `tool-${Date.now()}`)
  const toolName = String(call?.name || 'tool')
  const args = safeJsonParse(call?.arguments)
  const isError = Boolean(result?.message?.isError || result?.error)
  const status = result ? (isError ? 'failed' : 'completed') : 'running'
  const resultText = result ? extractTextFromBlocks(result.message?.content) : ''
  const meta = result?.meta && typeof result.meta === 'object' ? result.meta : null
  const errMsg = result?.error
    ? typeof result.error === 'string'
      ? result.error
      : result.error.reason || result.error.message || result.error.code || 'Tool failed'
    : isError
      ? resultText.slice(0, 500)
      : null

  if (toolName === 'bash' || toolName === 'pwsh') {
    return {
      id,
      type: 'command_execution',
      command: String(args.command || args.raw || toolName),
      cwd: meta?.cwd || args.workdir || '',
      status,
      exitCode: result ? parseBashExitCode(resultText, isError) : null,
      output: resultText,
      durationMs: null,
    }
  }

  if (toolName === 'edit' || toolName === 'write' || toolName === 'apply_patch') {
    const diffs = Array.isArray(meta?.diffs) ? meta.diffs : []
    const changes = diffs.length
      ? diffs.map((d) => {
          const oldLines = d.oldText == null ? 0 : String(d.oldText).split('\n').length
          const newLines = d.newText == null ? 0 : String(d.newText).split('\n').length
          return {
            path: d.path || meta?.path || args.file_path || '',
            kind: d.oldText == null ? 'create' : d.newText == null ? 'delete' : 'update',
            diff: buildUnifiedDiff(d.path || args.file_path || 'file', d.oldText, d.newText),
            additions: newLines,
            deletions: oldLines,
          }
        })
      : [
          {
            path: meta?.path || args.file_path || '',
            kind: toolName === 'write' ? 'create' : 'update',
            diff: '',
          },
        ].filter((c) => c.path)
    return {
      id,
      type: 'file_change',
      status,
      changes,
    }
  }

  if (toolName === 'web_search') {
    const queries = Array.isArray(args.queries) ? args.queries : args.query ? [args.query] : []
    return {
      id,
      type: 'web_search',
      query: queries.join(' · ') || 'Web Search',
      action: 'search',
      status,
      results: Array.isArray(meta?.sources) ? meta.sources : [],
    }
  }

  if (toolName === 'exit_plan_mode' && typeof args.plan === 'string' && args.plan.trim()) {
    return {
      id,
      type: 'plan',
      text: args.plan,
    }
  }

  const locations = []
  if (typeof args.file_path === 'string' && args.file_path) locations.push(args.file_path)
  else if (typeof args.path === 'string' && args.path) locations.push(args.path)

  return {
    id,
    type: 'tool_call',
    name: toolName,
    title: args.description || toolName,
    kind: toolName.startsWith('library_') || toolName === 'personal_manager' ? 'workspace_tool' : 'tool',
    status,
    arguments: args,
    output: resultText || undefined,
    error: errMsg || undefined,
    locations: locations.length ? locations : undefined,
  }
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const input =
    (Number(raw.inputTokens) || 0) +
    (Number(raw.cacheReadTokens) || 0) +
    (Number(raw.cacheWriteTokens) || 0)
  const output = Number(raw.outputTokens) || 0
  const total = Number(raw.totalTokens) || input + output
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: total,
    reasoningTokens: Number(raw.reasoningTokens) || 0,
  }
}

/**
 * Deterministically convert DSH raw `SessionEvent[]` into UAW `Turn[]`.
 */
export function normalizeDshEventsToTurns(events = []) {
  const turns = []
  let activeTurn = null
  const pendingCalls = new Map()
  let lastTurnNumber = 0

  const ensureTurn = (turnNum, time, seq) => {
    if (activeTurn) return activeTurn
    const id = `dsh-turn-${turnNum || ++lastTurnNumber}-${seq ?? Date.now()}`
    activeTurn = {
      id,
      status: 'running',
      startedAt: isoFromMs(time) || new Date().toISOString(),
      completedAt: null,
      durationMs: null,
      usage: null,
      error: null,
      items: [],
    }
    turns.push(activeTurn)
    return activeTurn
  }

  const upsertItem = (turn, item) => {
    const idx = turn.items.findIndex((x) => x.id === item.id)
    if (idx >= 0) turn.items[idx] = item
    else turn.items.push(item)
  }

  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || typeof ev !== 'object') continue
    const data = ev.data || {}
    switch (ev.type) {
      case 'turn/start': {
        lastTurnNumber = Number(data.turn) || lastTurnNumber + 1
        // If a user_message already created a pending turn right before turn/start, reuse it
        if (activeTurn && activeTurn.items.length === 1 && activeTurn.items[0].type === 'user_message' && !activeTurn._started) {
          activeTurn.id = `dsh-turn-${lastTurnNumber}-${ev.seq}`
          activeTurn.startedAt = isoFromMs(ev.time) || activeTurn.startedAt
          activeTurn._started = true
        } else {
          activeTurn = {
            id: `dsh-turn-${lastTurnNumber}-${ev.seq}`,
            status: 'running',
            startedAt: isoFromMs(ev.time) || new Date().toISOString(),
            completedAt: null,
            durationMs: null,
            usage: null,
            error: null,
            items: [],
            _started: true,
          }
          turns.push(activeTurn)
        }
        break
      }

      case 'user/message': {
        const srcKind = data?.source?.kind
        if (srcKind && srcKind !== 'user' && srcKind !== 'retry') break
        const text = extractTextFromBlocks(data.content)
        const attachments = extractAttachmentsFromBlocks(data.content)
        if (!text.trim() && !attachments.length) break
        const turn = ensureTurn(lastTurnNumber + 1, ev.time, ev.seq)
        upsertItem(turn, {
          id: String(data.id || `user-${ev.seq}`),
          type: 'user_message',
          text,
          attachments,
          createdAt: isoFromMs(ev.time),
        })
        break
      }

      case 'assistant/message': {
        const turn = ensureTurn(data.turn || lastTurnNumber, ev.time, ev.seq)
        const msg = data.message || {}
        const blocks = Array.isArray(msg.content) ? msg.content : []
        const reasoning = extractReasoningFromBlocks(blocks)
        if (reasoning.trim()) {
          upsertItem(turn, {
            id: `rsn-${msg.id || ev.seq}`,
            type: 'reasoning',
            summary: '',
            text: reasoning,
            streaming: false,
          })
        }
        const text = extractTextFromBlocks(blocks)
        if (text.trim()) {
          upsertItem(turn, {
            id: `asst-${msg.id || ev.seq}`,
            type: 'assistant_message',
            text,
            streaming: false,
            createdAt: isoFromMs(ev.time),
            completedAt: isoFromMs(ev.time),
          })
        }
        if (data.usage) {
          turn.usage = normalizeUsage(data.usage)
        }
        break
      }

      case 'tool/call': {
        const turn = ensureTurn(data.turn || lastTurnNumber, ev.time, ev.seq)
        pendingCalls.set(data.callId, data)
        upsertItem(turn, normalizeDshToolItem(data, null))
        break
      }

      case 'tool/result': {
        const turn = ensureTurn(data.turn || lastTurnNumber, ev.time, ev.seq)
        const callId = data.message?.toolCallId || data.callId
        const call = pendingCalls.get(callId) || { callId, name: 'tool', arguments: '{}' }
        upsertItem(turn, normalizeDshToolItem(call, data))
        break
      }

      case 'todo/write': {
        const turn = ensureTurn(lastTurnNumber, ev.time, ev.seq)
        const entries = Array.isArray(data.todos)
          ? data.todos.map((t) => ({
              content: String(t.content || ''),
              status: t.status || 'pending',
            }))
          : []
        if (entries.length) {
          upsertItem(turn, {
            id: `plan-todo-${ev.seq}`,
            type: 'plan',
            entries,
          })
        }
        break
      }

      case 'turn/end': {
        const turn = activeTurn || ensureTurn(data.turn || lastTurnNumber, ev.time, ev.seq)
        const reason = data.reason || {}
        if (reason.kind === 'error') {
          turn.status = 'failed'
          turn.error = reason.error?.message || reason.error?.code || '执行出错'
        } else if (reason.kind === 'aborted' || reason.kind === 'interrupted') {
          turn.status = 'interrupted'
        } else {
          turn.status = 'completed'
        }
        turn.completedAt = isoFromMs(ev.time) || new Date().toISOString()
        const startMs = Date.parse(turn.startedAt || '')
        const endMs = Date.parse(turn.completedAt || '')
        if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
          turn.durationMs = endMs - startMs
        }
        delete turn._started
        activeTurn = null
        break
      }

      default:
        break
    }
  }

  for (const t of turns) delete t._started
  return turns.map(normalizeTurn)
}

const DSH_MODES = Object.freeze([
  { id: 'on-request', name: '标准协作', description: '工具变更按需审批（标准模式）' },
  { id: 'plan', name: 'Plan 规划', description: '先产出可执行方案，经确认后再改动' },
  { id: 'never', name: '自动执行', description: '沙箱内免审批自动执行工具' },
])

export class DshProvider {
  constructor(ctx) {
    this.ctx = ctx
    this.id = 'dsh'
    this.name = 'DSH 内置'
    this.shortName = 'DSH'
    this.badge = 'DSH'
    this.accent = '#0ea5e9'
    this.description = 'DeepSeek Harness 内置原生 Agent（直连全部 Library / 个人管家 / 邮件工具与上下文）'
    this.protocol = 'dsh-host/cordis-inprocess'
    this.capabilities = {
      sessionList: true,
      sessionResume: true,
      sessionFork: true,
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
      quotaTracking: false,
      accountStatus: true,
      slashCommands: true,
      remoteSsh: false,
      remoteWs: false,
    }
    this.syncContract = [
      { field: 'sessions', owner: 'dsh-session-persistence', mode: '双向实时', note: '直接读写 $DSH_HOME/sessions，零迁移' },
      { field: 'tools', owner: 'dsh-cordis-tools', mode: '进程内直连', note: '全部 library_* / personal_manager / siling_mail 工具原生可用' },
      { field: 'model', owner: 'dsh-llm', mode: '双向同步', note: '与 DSH 设置页模型/API 配置共享真源' },
      { field: 'permissions', owner: 'dsh-permission-presets', mode: '双向同步', note: '同步沙箱、审批策略与 /plan 规划模式' },
    ]

    this.hostApi = null
    this._disposers = []
    this._createdIds = new Set()
    this._activeTurnBySession = new Map()
    this._pendingTurnReuseSessions = new Set()
    this._streamStateBySession = new Map()
    this._pendingCallsBySession = new Map()
    this._pendingApprovals = new Map()
    this._pendingQuestions = new Map()
    this._defaultPermissionProfile = 'default'
    this._sessionPermissionProfile = new Map()
  }

  async init(hostApi) {
    this.hostApi = hostApi
    this._attachListeners()
  }

  async dispose() {
    for (const d of this._disposers.splice(0)) {
      try {
        d()
      } catch {}
    }
    for (const [, pending] of this._pendingApprovals) {
      pending.resolve('cancelled')
    }
    this._pendingApprovals.clear()
    for (const [, pending] of this._pendingQuestions) {
      pending.reject(this._makeCancelledError())
    }
    this._pendingTurnReuseSessions.clear()
    this._pendingQuestions.clear()
  }

  _makeCancelledError() {
    const err = new Error('User cancelled question')
    err.name = 'UserQuestionError'
    err.code = 'ASK_CANCELLED'
    return err
  }

  _shouldInterceptInteraction() {
    const hub = this.ctx.get?.('agentHub') || this.ctx.agentHub
    return Boolean(hub && hub.subscribers && hub.subscribers.size > 0)
  }

  _attachListeners() {
    if (!this.ctx?.on) return

    // 1. Real-time streaming chunks (`agent/assistant-stream`)
    this._disposers.push(
      this.ctx.on(
        'agent/assistant-stream',
        ({ agent, frame }) => {
          const sid = agent?.id
          if (!sid || !frame || !this.hostApi) return
          const turnId = this._activeTurnBySession.get(sid) || `dsh-turn-${frame.turn || 1}`
          let state = this._streamStateBySession.get(sid)
          if (frame.type === 'start') {
            state = {
              attemptId: frame.attemptId,
              turnId,
              textIds: new Map(),
              reasoningIds: new Map(),
              hasDelta: false,
            }
            this._streamStateBySession.set(sid, state)
            return
          }
          if (!state || state.attemptId !== frame.attemptId) {
            state = {
              attemptId: frame.attemptId,
              turnId,
              textIds: new Map(),
              reasoningIds: new Map(),
              hasDelta: false,
            }
            this._streamStateBySession.set(sid, state)
          }
          if (frame.type === 'chunk' && frame.chunk) {
            const c = frame.chunk
            if (c.type === 'text-delta' && typeof c.text === 'string') {
              const itemId = state.textIds.get(c.index) || `asst-live-${frame.attemptId}-${c.index}`
              state.textIds.set(c.index, itemId)
              state.hasDelta = true
              this.hostApi.emitSessionEvent('local', sid, {
                type: 'item.delta',
                turnId: state.turnId,
                itemId,
                itemType: 'assistant_message',
                delta: c.text,
              })
            } else if (c.type === 'reasoning-delta' && typeof c.text === 'string') {
              const itemId = state.reasoningIds.get(c.index) || `rsn-live-${frame.attemptId}-${c.index}`
              state.reasoningIds.set(c.index, itemId)
              state.hasDelta = true
              this.hostApi.emitSessionEvent('local', sid, {
                type: 'item.delta',
                turnId: state.turnId,
                itemId,
                itemType: 'reasoning',
                delta: c.text,
              })
            } else if (c.type === 'usage' && c.usage) {
              this.hostApi.emitSessionEvent('local', sid, {
                type: 'session.usage',
                turnId: state.turnId,
                usage: normalizeUsage(c.usage),
              })
            }
          }
        },
        { global: true },
      ),
    )

    // 2. Durable session events (`session/event`)
    this._disposers.push(
      this.ctx.on(
        'session/event',
        (session, ev) => {
          const sid = session?.id
          if (!sid || !ev || !this.hostApi) return
          const data = ev.data || {}
          switch (ev.type) {
            case 'turn/start': {
              // If `user/message` just opened a pending turn right before `turn/start`,
              // reuse that turnId so user_message + assistant stay in one turn and
              // `turn/end` completes it without leaving an orphaned spinning turn.
              if (this._pendingTurnReuseSessions.has(sid)) {
                this._pendingTurnReuseSessions.delete(sid)
                this._streamStateBySession.delete(sid)
                break
              }
              const turnId = `dsh-turn-${data.turn || 1}-${ev.seq}`
              this._activeTurnBySession.set(sid, turnId)
              this._streamStateBySession.delete(sid)
              this.hostApi.emitSessionEvent('local', sid, {
                type: 'turn.started',
                turnId,
              })
              break
            }

            case 'user/message': {
              const srcKind = data?.source?.kind
              if (srcKind && srcKind !== 'user' && srcKind !== 'retry') break
              const text = extractTextFromBlocks(data.content)
              const attachments = extractAttachmentsFromBlocks(data.content)
              if (!text.trim() && !attachments.length) break
              let turnId = this._activeTurnBySession.get(sid)
              if (!turnId) {
                turnId = `dsh-turn-pending-${ev.seq}`
                this._activeTurnBySession.set(sid, turnId)
                this._pendingTurnReuseSessions.add(sid)
                this.hostApi.emitSessionEvent('local', sid, { type: 'turn.started', turnId })
              }
              this.hostApi.emitSessionEvent('local', sid, {
                type: 'item.upsert',
                turnId,
                item: {
                  id: String(data.id || `user-${ev.seq}`),
                  type: 'user_message',
                  text,
                  attachments,
                  createdAt: isoFromMs(ev.time),
                },
              })
              break
            }

            case 'assistant/message': {
              const turnId = this._activeTurnBySession.get(sid) || `dsh-turn-${data.turn || 1}-${ev.seq}`
              const streamState = this._streamStateBySession.get(sid)
              const msg = data.message || {}
              const blocks = Array.isArray(msg.content) ? msg.content : []
              const reasoning = extractReasoningFromBlocks(blocks)
              const text = extractTextFromBlocks(blocks)

              if (reasoning.trim()) {
                const firstRsnId = streamState?.reasoningIds?.size
                  ? [...streamState.reasoningIds.values()][0]
                  : `rsn-${msg.id || ev.seq}`
                this.hostApi.emitSessionEvent('local', sid, {
                  type: 'item.upsert',
                  turnId,
                  item: {
                    id: firstRsnId,
                    type: 'reasoning',
                    summary: '',
                    text: reasoning,
                    streaming: false,
                  },
                })
              }
              if (text.trim()) {
                const firstTextId = streamState?.textIds?.size
                  ? [...streamState.textIds.values()][0]
                  : `asst-${msg.id || ev.seq}`
                this.hostApi.emitSessionEvent('local', sid, {
                  type: 'item.upsert',
                  turnId,
                  item: {
                    id: firstTextId,
                    type: 'assistant_message',
                    text,
                    streaming: false,
                    createdAt: isoFromMs(ev.time),
                    completedAt: isoFromMs(ev.time),
                  },
                })
              }
              if (data.usage) {
                this.hostApi.emitSessionEvent('local', sid, {
                  type: 'session.usage',
                  turnId,
                  usage: normalizeUsage(data.usage),
                })
              }
              this._streamStateBySession.delete(sid)
              break
            }

            case 'tool/call': {
              const turnId = this._activeTurnBySession.get(sid) || `dsh-turn-${data.turn || 1}-${ev.seq}`
              let callMap = this._pendingCallsBySession.get(sid)
              if (!callMap) {
                callMap = new Map()
                this._pendingCallsBySession.set(sid, callMap)
              }
              callMap.set(data.callId, data)
              this.hostApi.emitSessionEvent('local', sid, {
                type: 'item.upsert',
                turnId,
                item: normalizeDshToolItem(data, null),
              })
              break
            }

            case 'tool/result': {
              const turnId = this._activeTurnBySession.get(sid) || `dsh-turn-${data.turn || 1}-${ev.seq}`
              const callId = data.message?.toolCallId || data.callId
              const call = this._pendingCallsBySession.get(sid)?.get(callId) || { callId, name: 'tool', arguments: '{}' }
              this.hostApi.emitSessionEvent('local', sid, {
                type: 'item.upsert',
                turnId,
                item: normalizeDshToolItem(call, data),
              })
              break
            }

            case 'todo/write': {
              const turnId = this._activeTurnBySession.get(sid) || `dsh-turn-${ev.seq}`
              const entries = Array.isArray(data.todos)
                ? data.todos.map((t) => ({ content: String(t.content || ''), status: t.status || 'pending' }))
                : []
              if (entries.length) {
                this.hostApi.emitSessionEvent('local', sid, {
                  type: 'item.upsert',
                  turnId,
                  item: { id: `plan-todo-${ev.seq}`, type: 'plan', entries },
                })
              }
              break
            }

            case 'turn/end': {
              const turnId = this._activeTurnBySession.get(sid) || `dsh-turn-${data.turn || 1}-${ev.seq}`
              const reason = data.reason || {}
              const status =
                reason.kind === 'error'
                  ? 'failed'
                  : reason.kind === 'aborted' || reason.kind === 'interrupted'
                    ? 'interrupted'
                    : 'completed'
              const error =
                reason.kind === 'error'
                  ? reason.error?.message || reason.error?.code || '执行出错'
                  : null
              this.hostApi.emitSessionEvent('local', sid, {
                type: 'turn.completed',
                turnId,
                status,
                error,
              })
              this._activeTurnBySession.delete(sid)
              this._pendingTurnReuseSessions.delete(sid)
              this._streamStateBySession.delete(sid)
              break
            }

            case 'session/title': {
              if (data.title) {
                this.hostApi.emitSessionEvent('local', sid, {
                  type: 'session.meta',
                  title: String(data.title),
                })
              }
              break
            }

            case 'model/selection':
            case 'permission/preset':
            case 'sandbox/mode':
            case 'approval/policy':
            case 'plan/mode': {
              queueMicrotask(() => {
                void this.getConfig('local', sid)
                  .then((config) => {
                    this.hostApi?.emitSessionEvent('local', sid, {
                      type: 'session.config',
                      config,
                    })
                  })
                  .catch(() => {})
              })
              break
            }

            default:
              break
          }
        },
        { global: true },
      ),
    )

    // 3. Agent status changes
    this._disposers.push(
      this.ctx.on(
        'agent/status',
        ({ agent, status }) => {
          if (!agent?.id || !this.hostApi) return
          this.hostApi.emitSessionEvent('local', agent.id, {
            type: 'session.status',
            status: status === 'running' ? 'running' : 'idle',
          })
        },
        { global: true },
      ),
    )

    // 4. Interactive tool approval waterfall (`approval/request`)
    this._disposers.push(
      this.ctx.on(
        'approval/request',
        async (req, next) => {
          if (!req?.agent?.id || !this.hostApi || !this._shouldInterceptInteraction()) {
            return next()
          }
          // In unified `accept-edits` mode, auto-approve workspace file edit tools while still
          // prompting the user for shell commands and non-edit tools.
          const sessionProfile =
            this._sessionPermissionProfile.get(req.agent.id) || this._defaultPermissionProfile || 'default'
          if (sessionProfile === 'accept-edits' && DSH_AUTO_EDIT_TOOLS.has(String(req.toolName || ''))) {
            return 'allowed-once'
          }
          const requestId = `dsh-appr-${randomUUID()}`
          const reason =
            req.displayReason?.zh ||
            req.displayReason?.['zh-CN'] ||
            req.displayReason?.en ||
            req.reason ||
            `允许执行工具 ${req.toolName}`
          const options = [
            { id: 'allow', label: '允许本次', kind: 'allow_once' },
            { id: 'deny', label: '拒绝', kind: 'reject_once' },
          ]
          this.hostApi.registerPendingRequest({
            requestId,
            kind: 'approval',
            targetId: 'local',
            nativeSessionId: req.agent.id,
            title: `工具审批 · ${req.toolName}`,
            description: reason,
            toolName: req.toolName,
            callId: req.callId || '',
            options,
          })
          return new Promise((resolve) => {
            const onAbort = () => {
              if (this._pendingApprovals.delete(requestId)) {
                this.hostApi?.resolvePendingRequest(requestId, { decision: 'cancelled' })
                resolve('cancelled')
              }
            }
            if (req.signal) {
              if (req.signal.aborted) {
                onAbort()
                return
              }
              req.signal.addEventListener('abort', onAbort, { once: true })
            }
            this._pendingApprovals.set(requestId, {
              resolve: (val) => {
                req.signal?.removeEventListener('abort', onAbort)
                resolve(val)
              },
            })
          })
        },
        { prepend: true },
      ),
    )

    // 5. Interactive user questions / plan review waterfall (`user-questions/request`)
    this._disposers.push(
      this.ctx.on(
        'user-questions/request',
        async (req, next) => {
          if (!req?.agent?.id || !this.hostApi || !this._shouldInterceptInteraction()) {
            return next()
          }
          const requestId = `dsh-q-${randomUUID()}`
          const questions = (Array.isArray(req.questions) ? req.questions : []).map((q, idx) => ({
            id: String(q.id || `q-${idx}`),
            header: q.header || (q.intent?.kind === 'plan-review' ? '方案确认' : ''),
            question: q.question || '',
            detail: q.detail || '',
            multiSelect: Boolean(q.multiSelect),
            isSecret: false,
            options: Array.isArray(q.options)
              ? q.options.map((o) => ({ label: o.label, description: o.description || '' }))
              : q.intent?.kind === 'plan-review'
                ? [
                    { label: q.intent.approve || '批准并执行', description: '按上述方案开始执行' },
                    { label: '暂不执行', description: '取消当前方案' },
                  ]
                : [],
          }))
          this.hostApi.registerPendingRequest({
            requestId,
            kind: 'user_input',
            targetId: 'local',
            nativeSessionId: req.agent.id,
            title: questions[0]?.header || 'DSH 等待你的回复',
            questions,
          })
          return new Promise((resolve, reject) => {
            const onAbort = () => {
              if (this._pendingQuestions.delete(requestId)) {
                this.hostApi?.resolvePendingRequest(requestId, { cancelled: true })
                reject(this._makeCancelledError())
              }
            }
            if (req.signal) {
              if (req.signal.aborted) {
                onAbort()
                return
              }
              req.signal.addEventListener('abort', onAbort, { once: true })
            }
            this._pendingQuestions.set(requestId, {
              questions,
              resolve: (val) => {
                req.signal?.removeEventListener('abort', onAbort)
                resolve(val)
              },
              reject: (err) => {
                req.signal?.removeEventListener('abort', onAbort)
                reject(err)
              },
            })
          })
        },
        { prepend: true },
      ),
    )

    // 6. Refresh status when LLM models/adapters change
    const emitFreshStatus = () => {
      void this.getRuntimeStatus('local')
        .then((st) => this.hostApi?.emitRuntimeStatus('local', st))
        .catch(() => {})
    }
    this._disposers.push(this.ctx.on('llm/adapters-updated', emitFreshStatus))
    this._disposers.push(this.ctx.on('llm/models-updated', emitFreshStatus))
  }

  async respondApproval(requestId, decision) {
    const pending = this._pendingApprovals.get(requestId)
    if (!pending) return
    this._pendingApprovals.delete(requestId)
    const d = String(decision || '').toLowerCase()
    const mapped =
      d === 'allow' || d === 'accept' || d === 'allow_once' || d === 'allow_always'
        ? 'allowed-once'
        : d === 'cancel' || d === 'cancelled'
          ? 'cancelled'
          : 'rejected'
    this.hostApi?.resolvePendingRequest(requestId, { decision: mapped })
    pending.resolve(mapped)
  }

  async respondUserInput(requestId, answers = {}) {
    const pending = this._pendingQuestions.get(requestId)
    if (!pending) return
    this._pendingQuestions.delete(requestId)
    const formatted = pending.questions.map((q) => {
      const raw = answers?.[q.id]
      const arr = Array.isArray(raw?.answers)
        ? raw.answers
        : Array.isArray(raw)
          ? raw
          : raw != null && String(raw).trim()
            ? [String(raw)]
            : []
      const matchedLabels = arr.filter((v) => q.options.some((o) => o.label === v))
      const customParts = arr.filter((v) => !q.options.some((o) => o.label === v))
      return {
        id: q.id,
        selected: matchedLabels,
        ...(customParts.length ? { custom: customParts.join('\n') } : {}),
      }
    })
    this.hostApi?.resolvePendingRequest(requestId, { answers })
    pending.resolve({ answers: formatted })
  }

  async _getCatalogSafe() {
    try {
      return await this.ctx.sessionController.modelCatalog()
    } catch {
      return { default: { provider: '', model: '' }, routableProviders: [], groups: [], failures: [] }
    }
  }

  async getRuntimeStatus() {
    const catalog = await this._getCatalogSafe()
    const totalModels = (catalog.groups || []).reduce((acc, g) => acc + (g.models?.length || 0), 0)
    let account = null
    try {
      const acctSvc = this.ctx.get?.('deepseekAccount')
      if (acctSvc?.getState) {
        const st = await acctSvc.getState()
        if (st && (st.loggedIn || st.email || st.user)) {
          account = {
            email: st.email || st.user?.email || '',
            planType: st.plan || 'DSH Account',
            label: st.email || 'DSH 已登录',
          }
        }
      }
    } catch {}

    const defaultLabel = catalog.default?.model
      ? `${catalog.default.provider ? `${catalog.default.provider} / ` : ''}${catalog.default.model}`
      : ''
    if (totalModels > 0 || catalog.default?.model) {
      return {
        state: 'ready',
        connected: true,
        message: defaultLabel ? `已就绪 · 默认 ${defaultLabel}` : `已就绪 · ${totalModels} 个可用模型`,
        account: account || { planType: `${catalog.groups?.length || 0} 个模型源` },
      }
    }
    return {
      state: 'auth_required',
      connected: true,
      message: '尚未配置 DSH 模型或 API Key，请在「设置 → 配置 DSH 模型」中添加',
      account,
    }
  }

  _readSessionPolicyState(session, nativeSessionId = null) {
    const permCatalog = this.ctx.permissionPresets?.catalog?.() || { options: [], defaultPreset: 'workspace-write' }
    const sandboxes = [
      { id: 'read-only', name: '只读', description: '仅允许读取文件，禁止写入或改动工作区' },
      { id: 'workspace-write', name: '工作区可写', description: '允许在当前工作区目录内修改文件与执行命令' },
      { id: 'danger-full-access', name: '完全访问', description: '不限沙箱目录范围，请谨慎使用' },
    ]
    let sandbox = 'workspace-write'
    let mode = 'on-request'
    const trackedProfile =
      (nativeSessionId && this._sessionPermissionProfile.get(nativeSessionId)) || ''

    if (session) {
      const preset = this.ctx.permissionPresets?.current?.(session) || permCatalog.defaultPreset || 'workspace-write'
      const sbOverride = this.ctx.get?.('sandboxPolicy')?.overrideOf?.(session)
      const apprOverride = this.ctx.get?.('approval')?.overrideOf?.(session)
      const planSnap = this.ctx.sessionProjections?.snapshot?.(session, ['plan'])?.values?.plan
      const planActive = planSnap ? (planSnap.pending ? !planSnap.active : Boolean(planSnap.active)) : false

      if (sbOverride) sandbox = sbOverride
      else if (preset === 'read-only' || preset === 'workspace-write' || preset === 'danger-full-access') {
        sandbox = preset
      }

      if (planActive) mode = 'plan'
      else if (apprOverride === 'never' || preset === 'danger-full-access' || preset === 'auto') mode = 'never'
      else if (trackedProfile === 'accept-edits' && sandbox === 'workspace-write') mode = 'accept-edits'
      else mode = 'on-request'
    } else if (this._defaultPermissionProfile) {
      const native = toNativePermission('dsh', this._defaultPermissionProfile)
      sandbox = native.sandbox
      mode = native.mode
    } else {
      const def = permCatalog.defaultPreset || 'workspace-write'
      if (def === 'read-only' || def === 'workspace-write' || def === 'danger-full-access') sandbox = def
      mode = def === 'danger-full-access' || def === 'auto' ? 'never' : 'on-request'
    }

    const permissionProfile = inferUnifiedPermissionProfile(
      'dsh',
      { current: { mode, sandbox, permissionProfile: trackedProfile || undefined } },
      this._defaultPermissionProfile || 'default',
    )
    return { sandbox, mode, permissionProfile, sandboxes, modes: [...DSH_MODES] }
  }

  async getConfig(_targetId = 'local', nativeSessionId = null) {
    const catalog = await this._getCatalogSafe()
    const models = []
    for (const group of catalog.groups || []) {
      for (const m of group.models || []) {
        const efforts = Array.isArray(m.reasoning?.efforts)
          ? m.reasoning.efforts.map((e) => ({
              id: e.id,
              name: e.name || e.id,
              description: e.description || '',
            }))
          : []
        models.push({
          id: encodeDshModelId(group.id, m.id),
          name: m.name || m.id,
          description: group.name || group.id,
          supportedEfforts: efforts,
          defaultEffort: m.reasoning?.defaultEffort || (efforts[0]?.id || ''),
        })
      }
    }

    let sel = null
    let session = null
    if (nativeSessionId) {
      session = this.ctx.sessions.get(nativeSessionId) || null
      const agent = this.ctx.agents.get(nativeSessionId)
      if (agent?.model?.current) {
        sel = agent.model.current()
      } else if (session) {
        const proj = this.ctx.sessionProjections.snapshot(session, ['modelSelection'])?.values?.modelSelection
        sel = proj?.next || proj?.lastUsed || null
      }
    }
    if (!sel) {
      sel = this.ctx.agentDefaultModel?.currentSelection?.() || catalog.default || null
    }

    const activeModelId = sel?.model
      ? encodeDshModelId(sel.provider || catalog.default?.provider || '', sel.model)
      : models[0]?.id || ''
    const matchedModel = models.find((m) => m.id === activeModelId) || models[0] || null
    const efforts = matchedModel?.supportedEfforts || []
    const effort = sel?.reasoningEffort || matchedModel?.defaultEffort || ''

    const policy = this._readSessionPolicyState(session, nativeSessionId)

    let commands = []
    if (nativeSessionId) {
      const agent = this.ctx.agents.get(nativeSessionId)
      if (agent && this.ctx.commands?.list) {
        try {
          commands = this.ctx.commands.list(agent).map((c) => ({
            name: String(c.name || '').replace(/^\//, ''),
            description: c.description || '',
            hint: c.input?.hint || '',
          }))
        } catch {}
      }
    }

    return applyUnifiedPermissionToConfig(
      'dsh',
      {
        source: 'dsh:llm+permissionPresets',
        current: {
          model: activeModelId,
          effort,
          mode: policy.mode,
          sandbox: policy.sandbox,
          permissionProfile: policy.permissionProfile,
        },
        model: activeModelId,
        effort,
        mode: policy.mode,
        sandbox: policy.sandbox,
        permissionProfile: policy.permissionProfile,
        models,
        efforts,
        modes: policy.modes,
        sandboxes: policy.sandboxes,
        commands,
        syncContract: this.syncContract,
      },
      {
        profileOverride: policy.permissionProfile,
        defaultProfile: this._defaultPermissionProfile || 'default',
      },
    )
  }

  async updateConfig(patch = {}, _targetId = 'local', nativeSessionId = null) {
    const current = await this.getConfig('local', nativeSessionId)
    const nextModelComposite = patch.model !== undefined ? patch.model : current.model
    const targetModelMeta = (current.models || []).find((m) => m.id === nextModelComposite) || null
    const targetEfforts = Array.isArray(targetModelMeta?.supportedEfforts) ? targetModelMeta.supportedEfforts : []
    let nextEffort = patch.effort !== undefined ? patch.effort : current.effort
    if (
      patch.model !== undefined &&
      patch.effort === undefined &&
      targetEfforts.length > 0 &&
      !targetEfforts.some((e) => e.id === nextEffort)
    ) {
      nextEffort = targetModelMeta?.defaultEffort || targetEfforts[0]?.id || ''
    }

    const modelOrEffortChanged =
      !nativeSessionId || nextModelComposite !== current.model || nextEffort !== current.effort
    const appliedModelChange = Boolean((patch.model !== undefined || patch.effort !== undefined) && modelOrEffortChanged)
    if (appliedModelChange) {
      const { provider, model } = decodeDshModelId(nextModelComposite, this.ctx.agentDefaultModel?.currentSelection?.()?.provider || '')
      if (provider && model) {
        const selection = {
          provider,
          model,
          ...(nextEffort ? { reasoningEffort: nextEffort } : {}),
        }
        if (nativeSessionId) {
          await this.ctx.sessionController.selectModel({
            sessionId: nativeSessionId,
            ...selection,
          })
        } else if (this.ctx.agentDefaultModel?.saveSelection) {
          await this.ctx.agentDefaultModel.saveSelection(selection)
        }
      }
    }

    const permResolution = resolveUnifiedPermissionPatch(
      patch,
      current.permissionProfile || this._defaultPermissionProfile || 'default',
    )
    if (!appliedModelChange && !permResolution.changed) {
      return current
    }
    if (permResolution.changed) {
      const nextProfile = normalizeUnifiedPermissionProfile(permResolution.profile, 'default')
      if (!nativeSessionId) {
        this._defaultPermissionProfile = nextProfile
      } else {
        this._sessionPermissionProfile.set(nativeSessionId, nextProfile)
        const native = toNativePermission('dsh', nextProfile)
        const resolved = await this.ctx.sessionController.resolveAgent(nativeSessionId)
        const agent = resolved?.agent
        const session = agent?.session || this.ctx.sessions.get(nativeSessionId)
        if (agent && session) {
          const curPlanSnap = this.ctx.sessionProjections.snapshot(session, ['plan'])?.values?.plan
          const curPlan = curPlanSnap ? (curPlanSnap.pending ? !curPlanSnap.active : Boolean(curPlanSnap.active)) : false

          if (native.sandbox === 'read-only' && native.approvalPolicy === 'ask') {
            this.ctx.permissionPresets.set(session, 'read-only')
          } else if (native.sandbox === 'workspace-write' && native.approvalPolicy === 'ask') {
            this.ctx.permissionPresets.set(session, 'workspace-write')
          } else if (native.sandbox === 'danger-full-access' && native.approvalPolicy === 'never') {
            this.ctx.permissionPresets.set(session, 'danger-full-access')
          } else {
            session.append('sandbox/mode', { mode: native.sandbox })
            const apprSvc = this.ctx.get?.('approval')
            if (apprSvc?.setPolicy) apprSvc.setPolicy(agent, native.approvalPolicy)
            else session.append('approval/policy', { policy: native.approvalPolicy })
          }

          if (native.planMode !== curPlan && this.ctx.commands?.execute) {
            await this.ctx.commands.execute(agent, native.planMode ? '/plan' : '/plan off', [], new AbortController().signal).catch(() => {})
          }
        }
      }
    }

    return this.getConfig('local', nativeSessionId)
  }

  async listSessions({ includeArchived = false } = {}) {
    const ac = new AbortController()
    const res = await this.ctx.sessionController.list({}, ac.signal)
    const items = Array.isArray(res?.items) ? res.items : []
    const archivedSet = new Set(this.ctx.workspaceRegistry?.archivedSessionIds || [])
    const out = []

    for (const item of items) {
      if (!item?.sessionId) continue
      // Skip subagent / side sessions
      if (item.origin === 'subagent' || item.origin === 'side') continue
      const origin = inferWorkspaceOrigin(item.sessionId)
      const pv = item.projections?.values || {}
      const isBlank = Boolean(item.blank ?? pv.sessionListMetadata?.blank)
      const hasCustomTitle = typeof pv.title === 'string' && pv.title.trim().length > 0
      const isArchived = archivedSet.has(item.sessionId)
      if (!includeArchived && isArchived) continue
      // Skip unused blank DSH scratch sessions (including auto-seeded blank library-* placeholders)
      // unless explicitly created in this runtime, custom-titled, or archived.
      if (isBlank && !this._createdIds.has(item.sessionId) && !hasCustomTitle && !isArchived) continue

      const title =
        (hasCustomTitle && pv.title.trim()) ||
        (origin?.label ? `${origin.label} 新会话` : 'DSH 会话')
      const modelSel = pv.modelSelection?.next || pv.modelSelection?.lastUsed || null
      const cwd = pv.workingDirectory || item.cwd || ''
      out.push({
        nativeSessionId: item.sessionId,
        targetId: 'local',
        title,
        preview: '',
        cwd,
        createdAt: isoFromMs(item.updatedAt),
        updatedAt: isoFromMs(item.updatedAt),
        status: item.running ? 'running' : 'idle',
        model: modelSel?.model ? encodeDshModelId(modelSel.provider || '', modelSel.model) : null,
        effort: modelSel?.reasoningEffort || null,
        source: origin ? `workspace:${origin.workspace}` : 'dsh',
        archivedNative: isArchived,
        blank: isBlank,
        workspaceOrigin: origin,
      })
    }
    return out
  }

  async createSession({ sessionId, cwd, model, effort, mode, sandbox, permissionProfile, title } = {}) {
    const requestedId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined

    // Idempotent reuse when a workspace asks for an existing explicit sessionId (e.g. siling-paper-<id>)
    if (requestedId) {
      const existingLive = this.ctx.sessions.get(requestedId)
      if (existingLive) {
        this._createdIds.add(requestedId)
        return this.loadSession(requestedId, { cwd })
      }
      try {
        const obs = await this.ctx.sessionQuery.observeSession(requestedId, { projectionMode: 'all' })
        obs[Symbol.dispose]?.()
        this._createdIds.add(requestedId)
        return this.loadSession(requestedId, { cwd })
      } catch {
        // Not found yet — fall through to create
      }
    }

    const created = await this.ctx.sessionController.create({
      ...(requestedId ? { sessionId: requestedId } : {}),
      ...(cwd ? { cwd } : {}),
    })
    const sid = created.sessionId
    this._createdIds.add(sid)

    if (title && String(title).trim()) {
      await this.ctx.sessionController.rename({ sessionId: sid, title: String(title).trim() }).catch(() => {})
    }
    const desiredProfile = permissionProfile || (mode || sandbox ? undefined : this._defaultPermissionProfile)
    if (model || effort || mode || sandbox || desiredProfile) {
      await this.updateConfig({ model, effort, mode, sandbox, permissionProfile: desiredProfile }, 'local', sid).catch(() => {})
    }
    return this.loadSession(sid, { cwd })
  }

  async loadSession(nativeSessionId, { cwd = '' } = {}) {
    let obs = null
    try {
      obs = await this.ctx.sessionQuery.observeSession(nativeSessionId, { projectionMode: 'all' })
      const turns = normalizeDshEventsToTurns(obs.events || [])
      const pv = obs.projections?.values || {}
      const origin = inferWorkspaceOrigin(nativeSessionId)
      const effectiveCwd = pv.workingDirectory || obs.header?.cwd || cwd || ''
      const title =
        (typeof pv.title === 'string' && pv.title.trim()) ||
        (turns[0]?.items?.find((i) => i.type === 'user_message')?.text || '').slice(0, 80) ||
        (origin?.label ? `${origin.label} 对话` : 'DSH 会话')
      const config = await this.getConfig('local', nativeSessionId)
      const liveAgent = this.ctx.agents.get(nativeSessionId)
      const archivedSet = new Set(this.ctx.workspaceRegistry?.archivedSessionIds || [])
      return {
        nativeSessionId,
        targetId: 'local',
        title,
        cwd: effectiveCwd,
        createdAt: isoFromMs(obs.header?.createdAt),
        updatedAt: isoFromMs(pv.sessionListMetadata?.lastPromptAt || obs.header?.createdAt),
        status: liveAgent?.status === 'running' ? 'running' : 'idle',
        model: config.model || null,
        effort: config.effort || null,
        mode: config.mode || null,
        sandbox: config.sandbox || null,
        config,
        commands: config.commands || [],
        archivedNative: archivedSet.has(nativeSessionId),
        workspaceOrigin: origin,
        turns,
      }
    } finally {
      obs?.[Symbol.dispose]?.()
    }
  }

  async _buildPromptContent({ text = '', attachments = [], references = [] }) {
    const content = []
    const refPrefix =
      Array.isArray(references) && references.length > 0
        ? references.map((r) => `@${typeof r === 'string' ? r : r.path || r.name || ''}`).filter(Boolean).join(' ') + '\n\n'
        : ''
    const combinedText = `${refPrefix}${String(text || '')}`.trim()
    if (combinedText) {
      content.push({ type: 'text', text: combinedText })
    }
    for (const att of Array.isArray(attachments) ? attachments : []) {
      if (!att) continue
      const mime = normalizeDshImageMime(att)
      if (/^image\/(png|jpeg|webp|gif)$/.test(mime) && att.path) {
        try {
          const buf = await readFile(att.path)
          content.push({
            type: 'image',
            mediaType: mime,
            data: buf.toString('base64'),
            name: att.name || 'image',
          })
        } catch {}
      } else if (att.path) {
        content.push({
          type: 'text',
          text: `[附件文件] ${att.name || att.path}: ${att.path}`,
        })
      }
    }
    return content
  }

  async prewarm({ nativeSessionId = '' } = {}) {
    if (!nativeSessionId) return
    await this.ctx.sessionController?.resolveAgent?.(nativeSessionId).catch(() => {})
  }

  async sendPrompt(nativeSessionId, input = {}, opts = {}) {
    if (opts.model || opts.effort || opts.mode || opts.sandbox || opts.permissionProfile) {
      await this.updateConfig(
        {
          model: opts.model,
          effort: opts.effort,
          mode: opts.mode,
          sandbox: opts.sandbox,
          permissionProfile: opts.permissionProfile,
        },
        'local',
        nativeSessionId,
      ).catch(() => {})
    }

    const rawText = String(input.text || '').trim()
    // Execute native DSH slash commands (e.g. /plan, /compact, /permission) directly
    if (rawText.startsWith('/') && this.ctx.commands?.execute) {
      const resolved = await this.ctx.sessionController.resolveAgent(nativeSessionId)
      if (resolved?.agent) {
        const list = this.ctx.commands.list?.(resolved.agent) || []
        const cmdName = rawText.split(/\s+/)[0].replace(/^\//, '')
        if (list.some((c) => String(c.name || '').replace(/^\//, '') === cmdName)) {
          const res = await this.ctx.commands.execute(resolved.agent, rawText, [], new AbortController().signal)
          if (res?.result?.text && this.hostApi) {
            const turnId = `dsh-cmd-${Date.now()}`
            this.hostApi.emitSessionEvent('local', nativeSessionId, { type: 'turn.started', turnId })
            this.hostApi.emitSessionEvent('local', nativeSessionId, {
              type: 'item.upsert',
              turnId,
              item: {
                id: `cmd-${Date.now()}`,
                type: 'system_notice',
                level: res.result.kind === 'error' ? 'error' : 'info',
                title: `/${cmdName}`,
                text: res.result.text,
              },
            })
            this.hostApi.emitSessionEvent('local', nativeSessionId, {
              type: 'turn.completed',
              turnId,
              status: res.result.kind === 'error' ? 'failed' : 'completed',
            })
          }
          return { accepted: true, command: cmdName }
        }
      }
    }

    const content = await this._buildPromptContent(input)
    if (!content.length) throw new Error('消息内容不能为空')
    await this.ctx.sessionController.prompt(
      {
        requestId: randomUUID(),
        sessionId: nativeSessionId,
        mode: 'queue',
        content,
      },
      new AbortController().signal,
    )
    return { accepted: true }
  }

  async steer(nativeSessionId, input = {}) {
    const content = await this._buildPromptContent(input)
    if (!content.length) return { accepted: false }
    await this.ctx.sessionController.prompt(
      {
        requestId: randomUUID(),
        sessionId: nativeSessionId,
        mode: 'steer',
        content,
      },
      new AbortController().signal,
    )
    return { accepted: true }
  }

  async interrupt(nativeSessionId) {
    await this.ctx.sessionController.cancel({ sessionId: nativeSessionId })
    return { ok: true }
  }

  async forkSession(nativeSessionId) {
    const res = await this.ctx.sessionController.fork({ sessionId: nativeSessionId })
    this._createdIds.add(res.sessionId)
    return this.loadSession(res.sessionId)
  }

  async renameSession(nativeSessionId, title) {
    await this.ctx.sessionController.rename({ sessionId: nativeSessionId, title })
  }

  async archiveSession(nativeSessionId, archived) {
    if (archived) {
      await this.ctx.workspaceRegistry.archiveSession(nativeSessionId, { stopActivity: true })
    } else {
      await this.ctx.workspaceRegistry.unarchiveSession(nativeSessionId)
    }
  }

  async getDiagnostics() {
    const catalog = await this._getCatalogSafe()
    return {
      protocol: this.protocol,
      routableProviders: catalog.routableProviders || [],
      groupCount: (catalog.groups || []).length,
      liveAgents: this.ctx.agents?.list?.().length || 0,
      liveSessions: this.ctx.sessions?.list?.().length || 0,
    }
  }
}

export function apply(ctx) {
  const provider = new DshProvider(ctx)
  ctx.effect(() => ctx.agentHub.registerProvider(provider))
}
