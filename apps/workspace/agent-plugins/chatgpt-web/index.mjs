/**
 * Cordis Plugin: `unified-agent-chatgpt-web`
 *
 * Connects UAW to a signed-in ChatGPT tab through the Chrome companion.
 * The extension reads visible turns, submits prompts, and applies model and
 * conversation changes using the page's native controls.
 * - Persisted atomically in `<hub.dataDir>/chatgpt-web-sessions.json` (`0o600`).
 * - Renders inside the standard UAW Markdown/KaTeX/Code timeline and integrates
 *   with Cross-Agent Handoff & MCP consultation search/read tools.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { makeSessionKey, normalizeTurn, parseSessionKey } from '../../agent-hub/contract.mjs'

export const name = 'unified-agent-chatgpt-web'
export const inject = ['agentHub']

const MAX_STORED_CONVERSATIONS = 500
const DEFAULT_READ_MAX_CHARS = 40_000
const DEFAULT_TURN_TIMEOUT_MS = 180_000
const BRIDGE_DISCONNECTED_ERROR =
  'Chrome ChatGPT 伴随扩展未连接：请确保 Chrome 已加载 v0.4.0 伴随扩展、已测试连接成功，并保持打开 chatgpt.com 标签页。'

function sanitizeUrl(raw = '') {
  const s = String(raw || '').trim()
  if (!s) return ''
  try {
    const parsed = new URL(s)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString()
    }
  } catch {
    // Reject malformed or unsafe URL schemes (e.g., javascript:)
  }
  return ''
}

function extractConversationIdFromUrl(url = '') {
  if (!url) return ''
  const m = /\/c\/([a-zA-Z0-9_-]{4,128})(?:[/?#]|$)/.exec(url)
  return m ? m[1] : ''
}

function deterministicConversationId(url = '', title = '', messages = []) {
  const fromUrl = extractConversationIdFromUrl(url)
  if (fromUrl) return fromUrl
  const seed = `${url}|${title}|${messages[0]?.text?.slice(0, 120) || Date.now()}`
  const hash = createHash('sha256').update(seed).digest('hex').slice(0, 14)
  return `chatgpt-${hash}`
}

function normalizeRole(raw = '') {
  const r = String(raw || '').trim().toLowerCase()
  if (r === 'user' || r === 'human' || r === 'you') return 'user'
  if (r === 'assistant' || r === 'chatgpt' || r === 'gpt' || r === 'model' || r === 'ai') return 'assistant'
  if (r === 'system') return 'system'
  return 'assistant'
}

function normalizeMessages(rawMessages = []) {
  if (!Array.isArray(rawMessages)) return []
  const out = []
  for (let i = 0; i < rawMessages.length; i++) {
    const m = rawMessages[i]
    if (!m || typeof m !== 'object') continue
    const text = String(m.text ?? m.content ?? '').trim()
    const attachments = Array.isArray(m.attachments) ? m.attachments : []
    if (!text && attachments.length === 0) continue
    out.push({
      id: String(m.id || `msg-${i + 1}`),
      role: normalizeRole(m.role || m.author || 'assistant'),
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      createdAt: m.createdAt || null,
    })
  }
  return out
}

function extractPreview(messages = []) {
  const firstUser = messages.find((m) => m.role === 'user' && m.text)
  const fallback = messages.find((m) => m.text)
  const raw = firstUser?.text || fallback?.text || ''
  return raw.replace(/\s+/g, ' ').trim().slice(0, 220)
}

function deriveTitle(explicitTitle = '', messages = []) {
  const cleaned = String(explicitTitle || '')
    .replace(/\s*[|–—-]\s*ChatGPT\s*$/i, '')
    .trim()
  if (cleaned && cleaned.toLowerCase() !== 'chatgpt') return cleaned.slice(0, 160)
  const firstUser = messages.find((m) => m.role === 'user' && m.text)
  if (firstUser) {
    const firstLine = firstUser.text.split(/\r?\n/).find((l) => l.trim()) || firstUser.text
    return firstLine.replace(/^[#>*\-\s]+/, '').trim().slice(0, 100) || 'ChatGPT 网页会话'
  }
  return 'ChatGPT 网页会话'
}

function buildTurnsFromMessages(messages = []) {
  const turns = []
  let current = null
  let turnIdx = 0

  const flush = () => {
    if (current && current.items.length > 0) {
      turns.push(normalizeTurn(current))
    }
    current = null
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    const attachments = Array.isArray(msg?.attachments) ? msg.attachments : []
    if (!msg?.text && attachments.length === 0) continue
    if (msg.role === 'user') {
      flush()
      turnIdx += 1
      current = {
        id: `cgpt-turn-${turnIdx}`,
        status: 'completed',
        startedAt: msg.createdAt || null,
        completedAt: msg.createdAt || null,
        items: [
          {
            id: msg.id || `cgpt-u-${i + 1}`,
            type: 'user_message',
            text: msg.text || '',
            ...(attachments.length > 0 ? { attachments } : {}),
            createdAt: msg.createdAt || null,
          },
        ],
      }
    } else {
      if (!current) {
        turnIdx += 1
        current = {
          id: `cgpt-turn-${turnIdx}`,
          status: 'completed',
          startedAt: msg.createdAt || null,
          completedAt: msg.createdAt || null,
          items: [],
        }
      }
      current.completedAt = msg.createdAt || current.completedAt
      current.items.push({
        id: msg.id || `cgpt-a-${i + 1}`,
        type: msg.role === 'system' ? 'system_notice' : 'assistant_message',
        text: msg.text,
        streaming: false,
        createdAt: msg.createdAt || null,
      })
    }
  }
  flush()
  return turns
}

function parseChatGptExportMapping(obj) {
  if (!obj || typeof obj !== 'object' || !obj.mapping || typeof obj.mapping !== 'object') return null
  const nodes = obj.mapping
  // Walk from current_node backwards when available, else sort by create_time
  const ordered = []
  if (obj.current_node && nodes[obj.current_node]) {
    const seen = new Set()
    let cur = obj.current_node
    while (cur && nodes[cur] && !seen.has(cur)) {
      seen.add(cur)
      ordered.push(nodes[cur])
      cur = nodes[cur].parent
    }
    ordered.reverse()
  } else {
    ordered.push(
      ...Object.values(nodes).sort((a, b) => (a?.message?.create_time || 0) - (b?.message?.create_time || 0)),
    )
  }

  const messages = []
  for (const node of ordered) {
    const m = node?.message
    if (!m || !m.author) continue
    const role = m.author.role
    if (role !== 'user' && role !== 'assistant') continue
    const parts = Array.isArray(m.content?.parts) ? m.content.parts : []
    const text = parts
      .map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim()
    if (!text) continue
    const ts = typeof m.create_time === 'number' && m.create_time > 0 ? new Date(m.create_time * 1000).toISOString() : null
    messages.push({ id: m.id || node.id, role, text, createdAt: ts })
  }
  if (!messages.length) return null
  const updatedAt =
    typeof obj.update_time === 'number' && obj.update_time > 0 ? new Date(obj.update_time * 1000).toISOString() : null
  const createdAt =
    typeof obj.create_time === 'number' && obj.create_time > 0 ? new Date(obj.create_time * 1000).toISOString() : null
  return {
    conversationId: obj.conversation_id || obj.id || '',
    title: obj.title || '',
    url: obj.conversation_id || obj.id ? `https://chatgpt.com/c/${obj.conversation_id || obj.id}` : '',
    model: obj.default_model_slug || '',
    createdAt,
    updatedAt,
    messages,
  }
}

/**
 * Parse raw pasted Markdown / plain text or ChatGPT JSON export into structured messages.
 */
export function parseImportedChatGptContent({ title = '', url = '', text = '', model = '', conversationId = '', projectHint = '' } = {}) {
  const raw = String(text || '').trim()
  if (!raw) throw new Error('导入内容不能为空')

  // 1. Try JSON format (ChatGPT export or structured messages payload)
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      const list = Array.isArray(parsed) ? parsed : [parsed]
      const extracted = []
      for (const item of list) {
        const fromMapping = parseChatGptExportMapping(item)
        if (fromMapping) {
          extracted.push({
            ...fromMapping,
            title: title || fromMapping.title,
            url: url || fromMapping.url,
            model: model || fromMapping.model,
            projectHint,
          })
        } else if (item && Array.isArray(item.messages)) {
          extracted.push({
            conversationId: item.conversationId || item.id || conversationId,
            title: item.title || title,
            url: item.url || url,
            model: item.model || model,
            projectHint: item.projectHint || projectHint,
            messages: item.messages,
          })
        }
      }
      if (extracted.length > 0) return extracted
    } catch {
      // Not JSON — fall through to Markdown / plain text parsing
    }
  }

  // 2. Parse Markdown / transcript markers (User / Assistant / ChatGPT / You said / ChatGPT said)
  const roleHeaderRe =
    /^(?:#{1,4}\s*)?(?:\*\*)?(User|You|You said|Human|用户|我|Assistant|ChatGPT|ChatGPT said|GPT|AI|助手)(?:\*\*)?\s*[:：]?\s*(.*)$/i

  const lines = raw.split(/\r?\n/)
  const messages = []
  let curRole = null
  let curLines = []

  const pushCurrent = () => {
    const joined = curLines.join('\n').trim()
    if (joined) {
      messages.push({
        id: `imp-${messages.length + 1}`,
        role: curRole || 'user',
        text: joined,
      })
    }
    curLines = []
  }

  let inFence = false
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      curLines.push(line)
      continue
    }
    if (!inFence) {
      const m = roleHeaderRe.exec(line.trim())
      if (m) {
        pushCurrent()
        const tag = m[1].toLowerCase()
        curRole = /^(user|you|you said|human|用户|我)$/.test(tag) ? 'user' : 'assistant'
        if (m[2] && m[2].trim()) curLines.push(m[2].trim())
        continue
      }
    }
    curLines.push(line)
  }
  pushCurrent()

  if (!messages.length) {
    messages.push({ id: 'imp-1', role: 'assistant', text: raw })
  }

  return [
    {
      conversationId,
      title,
      url,
      model,
      projectHint,
      messages,
    },
  ]
}

export class ChatGptWebProvider {
  constructor(options = {}) {
    this.id = 'chatgpt-web'
    this.name = 'ChatGPT 网页'
    this.shortName = 'ChatGPT'
    this.badge = 'GPT'
    this.accent = '#10a37f'
    this.description =
      '通过 Chrome v0.4.0 双向伴随扩展直连已登录的 ChatGPT 网页标签页（零 Cookie 抓取、不绕人机验证），支持在 UAW 中直接发消息、实时流式接收、跨 Agent 咨询与会话同步。'
    this.protocol = 'web-companion/bidirectional-v2'

    this.dataDir = options.dataDir || ''
    this.file = this.dataDir ? join(this.dataDir, 'chatgpt-web-sessions.json') : ''
    this.companionServer = options.companionServer || null
    this.turnTimeoutMs =
      typeof options.turnTimeoutMs === 'number' && options.turnTimeoutMs > 0
        ? options.turnTimeoutMs
        : DEFAULT_TURN_TIMEOUT_MS
    this.hostApi = null
    this.loaded = false
    this.writeQueue = Promise.resolve()
    this.storeData = { version: 1, sessions: {} }
    this.activeCommands = new Map()
    this.pendingControls = new Set()
    this._cleanupFns = new Set()

    this.capabilities = {
      sessionList: true,
      sessionResume: true,
      sessionFork: false,
      sessionRename: 'overlay',
      sessionArchive: 'native',
      sessionCompact: false,
      streaming: true,
      interrupt: true,
      steerWhileRunning: false,
      interactiveApproval: false,
      userInputRequests: false,
      reasoningStream: false,
      toolCallStream: false,
      diffView: false,
      planView: false,
      imageAttachments: false,
      fileReferences: true,
      modelSelection: true,
      reasoningEffortSelection: true,
      executionModeSelection: false,
      sandboxSelection: false,
      quotaTracking: false,
      accountStatus: false,
      slashCommands: false,
      remoteSsh: false,
      remoteWs: false,
      readOnly: false,
      webCompanion: true,
      bidirectionalWebBridge: true,
    }

    this.syncContract = [
      {
        field: 'bridge',
        label: '双向 DOM 桥接',
        mode: 'bidirectional',
        source: 'Chrome 扩展 · 零 Cookie / 不绕人机验证',
      },
      {
        field: 'streaming',
        label: '流式回复同步',
        mode: 'live_read',
        source: 'DOM MutationObserver 实时推送',
      },
      {
        field: 'archive',
        label: '原网页会话归档',
        mode: 'bidirectional',
        source: '本地持久化快照 + 原网页跳转链接',
      },
      {
        field: 'handoff',
        label: '跨 Agent 接力与咨询',
        mode: 'bidirectional',
        source: 'Handoff 迁移 / MCP uaw_consult_agent',
      },
    ]
  }

  async dispose() {
    for (const cleanup of [...this._cleanupFns]) {
      try {
        cleanup()
      } catch {
        // Ignore cleanup errors
      }
    }
    this._cleanupFns.clear()
    this.activeCommands.clear()
  }

  _getBridgeState() {
    const state =
      this.companionServer?.getBridgeState?.() ||
      this.hostApi?.getCompanionBridgeState?.() ||
      null
    if (state && typeof state === 'object') return state
    return {
      bridgeConnected: false,
      openTabs: [],
      openTabCount: 0,
      lastPollAt: null,
      extensionVersion: '',
    }
  }

  _enqueueBridgeCommand(cmd) {
    if (this.companionServer?.enqueueChatGptCommand) {
      return this.companionServer.enqueueChatGptCommand(cmd)
    }
    if (typeof this.hostApi?.enqueueChatGptCommand === 'function') {
      return this.hostApi.enqueueChatGptCommand(cmd)
    }
    throw new Error(BRIDGE_DISCONNECTED_ERROR)
  }

  _subscribeBridgeEvents(handler) {
    if (this.companionServer?.subscribeChatGptEvents) {
      return this.companionServer.subscribeChatGptEvents(handler)
    }
    if (typeof this.hostApi?.subscribeChatGptEvents === 'function') {
      return this.hostApi.subscribeChatGptEvents(handler)
    }
    return () => {}
  }

  async init(hostApi) {
    this.hostApi = hostApi
    if (!this.dataDir && typeof hostApi?.getDataDir === 'function') {
      this.dataDir = hostApi.getDataDir()
      this.file = join(this.dataDir, 'chatgpt-web-sessions.json')
    }
    await this._ensureLoaded()
  }

  async _ensureLoaded() {
    if (this.loaded) return this.storeData
    if (!this.file) {
      this.loaded = true
      return this.storeData
    }
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
        this.storeData = { version: 1, sessions: parsed.sessions }
      }
    } catch {
      // Missing or unreadable file: start with empty store cleanly
    }
    this.loaded = true
    return this.storeData
  }

  _save() {
    if (!this.file) return Promise.resolve()
    const snapshot = JSON.stringify(this.storeData, null, 2)
    this.writeQueue = this.writeQueue
      .catch(() => {})
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true })
        const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`
        await writeFile(tmp, snapshot, { encoding: 'utf8', mode: 0o600 })
        await rename(tmp, this.file)
      })
    return this.writeQueue
  }

  _toSummary(rec) {
    const messages = Array.isArray(rec.messages) ? rec.messages : []
    return {
      nativeSessionId: rec.conversationId,
      sessionKey: makeSessionKey(this.id, 'local', rec.conversationId),
      providerId: this.id,
      targetId: 'local',
      title: rec.title || 'ChatGPT 网页会话',
      preview: extractPreview(messages),
      cwd: rec.cwd || '',
      createdAt: rec.createdAt || rec.syncedAt || null,
      updatedAt: rec.updatedAt || rec.syncedAt || null,
      syncedAt: rec.syncedAt || null,
      status: this.activeCommands.has(rec.conversationId) ? 'running' : 'idle',
      model: rec.webConfig?.current?.model || rec.model || null,
      source: 'chatgpt-web',
      archivedNative: Boolean(rec.archivedNative),
      externalUrl: rec.url || '',
      readOnly: false,
      messageCount: messages.length,
      projectHint: rec.projectHint || '',
    }
  }

  async getRuntimeStatus() {
    await this._ensureLoaded()
    const syncedCount = Object.keys(this.storeData.sessions).length
    const bridge = this._getBridgeState()
    if (bridge.bridgeConnected && bridge.openTabCount > 0) {
      return {
        state: 'ready',
        available: true,
        authenticated: true,
        readOnly: false,
        webCompanion: true,
        bidirectionalWebBridge: true,
        bridgeConnected: true,
        openTabCount: bridge.openTabCount,
        extensionVersion: bridge.extensionVersion || '',
        syncedCount,
        detail: `网页双向桥接在线（${bridge.openTabCount} 个 ChatGPT 标签页 · 已同步 ${syncedCount} 条）`,
        account: {
          type: 'web-companion',
          planType: `双向在线 · ${bridge.openTabCount} 标签页`,
        },
      }
    }
    if (bridge.bridgeConnected) {
      return {
        state: 'ready',
        available: true,
        authenticated: true,
        readOnly: false,
        webCompanion: true,
        bidirectionalWebBridge: true,
        bridgeConnected: true,
        openTabCount: 0,
        extensionVersion: bridge.extensionVersion || '',
        syncedCount,
        detail: '扩展已连接 · 发送时将自动打开 chatgpt.com 标签页',
        account: {
          type: 'web-companion',
          planType: '扩展已连接',
        },
      }
    }
    return {
      state: 'degraded',
      available: true,
      authenticated: false,
      readOnly: false,
      webCompanion: true,
      bidirectionalWebBridge: true,
      bridgeConnected: false,
      openTabCount: 0,
      extensionVersion: '',
      syncedCount,
      detail: 'Chrome 伴随扩展未连接（可浏览已同步历史；连接扩展后可直接发消息）',
      account: {
        type: 'web-companion',
        planType: syncedCount > 0 ? `已同步 ${syncedCount} 条` : '未连扩展',
      },
    }
  }

  async getStatus() {
    return this.getRuntimeStatus()
  }

  async webControl(nativeId, action, patch = {}) {
    await this._ensureLoaded()
    const id = this._resolveConversationId(nativeId)
    const rec = this.storeData.sessions[id]
    if (id && !rec) throw new Error('未找到目标会话')
    if (this.pendingControls.has(id)) throw new Error('正在等待 Chrome 确认上一项操作')
    if (this.activeCommands.has(id)) throw new Error('请等当前回复完成后再操作')
    const newChat = !rec || Boolean(rec.isNewChat)
    const url = rec?.url || ''
    const linked = /^https:\/\/(?:chatgpt\.com|chat\.openai\.com)\/(?:g\/[\w-]+\/)?c\/([\w-]+)\/?(?:[?#].*)?$/.exec(url)
    const lifecycle = ['archive', 'unarchive', 'delete'].includes(action)
    if (lifecycle && !linked && (newChat || !url)) return null
    if ((!newChat || lifecycle) && (!linked || (rec.externalConversationId && rec.externalConversationId !== linked[1]))) {
      throw new Error('无法核对原网页会话地址')
    }
    const bridge = this._getBridgeState()
    if (!bridge.bridgeConnected) throw new Error(BRIDGE_DISCONNECTED_ERROR)
    const [major, minor] = String(bridge.extensionVersion).split('.').map(Number)
    if (!(major > 0 || minor >= 4)) throw new Error('请在 Chrome 扩展管理页重新加载 UAW 伴随扩展 v0.4.0')
    const commandId = randomUUID()
    const deadline = Date.now() + 30000
    this.pendingControls.add(id)
    const config = await new Promise((resolve, reject) => {
      let unsubscribe
      let timer
      const finish = (err, value) => {
        clearTimeout(timer)
        unsubscribe?.()
        this._cleanupFns.delete(cancel)
        if (err) reject(err)
        else resolve(value)
      }
      const cancel = () => finish(new Error('网页操作已结束，请刷新核对'))
      this._cleanupFns.add(cancel)
      unsubscribe = this._subscribeBridgeEvents(ev => {
        if (ev.event !== 'control_result' || ev.commandId !== commandId || ev.sessionId !== id) return
        finish(ev.error ? new Error(ev.error) : null, ev.config)
      })
      timer = setTimeout(() => finish(new Error('Chrome 未确认操作，请核对网页状态后重试')), 31000)
      try {
        this._enqueueBridgeCommand({ type: 'web_control', commandId, sessionId: id, action, patch, deadline,
          conversationId: linked?.[1] || '', url: linked ? url : 'https://chatgpt.com/', newChat })
      } catch (err) { finish(err) }
    }).finally(() => this.pendingControls.delete(id))
    if (!lifecycle) {
      if (!config?.current || !Array.isArray(config.models)) throw new Error('网页返回的模型配置不完整')
      const current = this.storeData.sessions[id]
      if (current) {
        current.webConfig = config
        if (action === 'configure') current.webSelection = { ...config.current }
        await this._save()
      }
    }
    return config
  }

  async updateConfig(patch, _target, id) {
    return this.webControl(id, 'configure', patch)
  }

  async archiveSession(id, archived) {
    await this.webControl(id, archived ? 'archive' : 'unarchive')
    const rec = this.storeData.sessions[this._resolveConversationId(id)]
    if (rec) { rec.archivedNative = archived; await this._save() }
  }

  async deleteSession(id) {
    await this.webControl(id, 'delete')
    return this.deleteConversation(id)
  }

  async getConfig(_target, id) {
    const config = this.storeData.sessions[id]?.webConfig
    if (config) return config
    return {
      source: 'chatgpt-web:bidirectional',
      readOnly: false,
      current: { model: '', effort: '', mode: '', sandbox: '' },
      models: [],
      efforts: [],
      modes: [],
      sandboxes: [],
      syncContract: this.syncContract,
    }
  }

  async listSessions() {
    await this._ensureLoaded()
    return Object.values(this.storeData.sessions)
      .map((rec) => this._toSummary(rec))
      .sort((a, b) => (Date.parse(b.updatedAt || b.createdAt || 0) || 0) - (Date.parse(a.updatedAt || a.createdAt || 0) || 0))
  }

  async loadSession(nativeSessionId) {
    await this._ensureLoaded()
    const id = this._resolveConversationId(nativeSessionId)
    const rec = this.storeData.sessions[id]
    if (!rec) {
      throw new Error(`未找到已同步的 ChatGPT 网页会话: ${id}`)
    }
    const messages = Array.isArray(rec.messages) ? rec.messages : []
    return {
      nativeSessionId: rec.conversationId,
      title: rec.title || 'ChatGPT 网页会话',
      preview: extractPreview(messages),
      cwd: rec.cwd || '',
      createdAt: rec.createdAt || rec.syncedAt || null,
      updatedAt: rec.updatedAt || rec.syncedAt || null,
      syncedAt: rec.syncedAt || null,
      status: this.activeCommands.has(rec.conversationId) ? 'running' : 'idle',
      model: rec.webConfig?.current?.model || rec.model || null,
      externalUrl: rec.url || '',
      readOnly: false,
      isNewChat: Boolean(rec.isNewChat),
      archivedNative: Boolean(rec.archivedNative),
      messageCount: messages.length,
      projectHint: rec.projectHint || '',
      turns: buildTurnsFromMessages(messages),
      config: await this.getConfig('local', rec.conversationId),
      commands: [],
    }
  }

  async createSession({ cwd = '', title = '', model, effort } = {}) {
    await this._ensureLoaded()
    const now = new Date().toISOString()
    const conversationId = `draft-${randomUUID().slice(0, 12)}`
    const cleanTitle = String(title || '').trim() || '新 ChatGPT 网页对话'
    const rec = {
      conversationId,
      externalConversationId: '',
      title: cleanTitle,
      url: 'https://chatgpt.com/',
      isNewChat: true,
      webSelection: model || effort ? { model, effort } : null,
      model: '',
      projectHint: '',
      cwd: String(cwd || '').trim(),
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
      messages: [],
    }
    this.storeData.sessions[conversationId] = rec
    await this._save()
    const status = await this.getRuntimeStatus()
    this.hostApi?.emitRuntimeStatus?.('local', status)

    return {
      nativeSessionId: rec.conversationId,
      title: rec.title,
      preview: '',
      cwd: rec.cwd,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      syncedAt: rec.syncedAt,
      status: 'idle',
      model: null,
      externalUrl: rec.url,
      readOnly: false,
      isNewChat: true,
      messageCount: 0,
      projectHint: '',
      turns: [],
      config: await this.getConfig('local', rec.conversationId),
      commands: [],
    }
  }

  _buildPromptText(input = {}) {
    const refs = Array.isArray(input.references) ? input.references : []
    let text = String(input.text || '').trim()
    if (refs.length) {
      const refPrefix = refs.map((r) => `@${r.path || r}`).join(' ')
      text = text ? `${refPrefix}\n\n${text}` : refPrefix
    }
    const attachments = Array.isArray(input.attachments) ? input.attachments : []
    for (const att of attachments) {
      if (att?.path) {
        text = text ? `${text}\n\n[Attached file: ${att.path}]` : `[Attached file: ${att.path}]`
      }
    }
    if (!text) throw new Error('消息内容不能为空')
    return text
  }

  async _dispatchTurn(sessionId, input = {}, { emit = null, timeoutMs = this.turnTimeoutMs } = {}) {
    await this._ensureLoaded()
    const convId = this._resolveConversationId(sessionId)
    const rec = this.storeData.sessions[convId]
    if (!rec) {
      throw new Error(`未找到 ChatGPT 网页会话: ${convId}`)
    }

    if (this.pendingControls.has(convId)) throw new Error('请等待网页操作完成后再发送')
    const bridge = this._getBridgeState()
    if (!bridge.bridgeConnected) {
      const err = new Error(BRIDGE_DISCONNECTED_ERROR)
      err.code = 'BRIDGE_DISCONNECTED'
      err.statusCode = 400
      throw err
    }

    const promptText = this._buildPromptText(input)
    const now = new Date().toISOString()
    const startedMs = Date.now()
    const turnId = `cgpt-live-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const userItemId = `${turnId}-user`
    const assistantItemId = `${turnId}-assistant`

    const emitFn = (ev) => {
      if (typeof emit === 'function') {
        try {
          emit(ev)
        } catch {
          // Isolate custom emit callback errors
        }
      }
      this.hostApi?.emitSessionEvent?.('local', convId, ev)
    }

    const safeAttachments = Array.isArray(input.attachments) ? input.attachments : []
    if (!Array.isArray(rec.messages)) rec.messages = []
    rec.messages.push({
      id: userItemId,
      role: 'user',
      text: promptText,
      ...(safeAttachments.length > 0 ? { attachments: safeAttachments } : {}),
      createdAt: now,
    })
    rec.updatedAt = now
    const titleChanged = !rec.title || rec.title === '新 ChatGPT 网页对话'
    if (titleChanged) {
      rec.title = deriveTitle('', rec.messages)
    }
    await this._save()

    emitFn({
      type: 'turn.started',
      turnId,
      initialItems: [
        {
          id: userItemId,
          type: 'user_message',
          text: promptText,
          attachments: safeAttachments,
          createdAt: now,
        },
      ],
    })
    emitFn({
      type: 'item.upsert',
      turnId,
      item: {
        id: assistantItemId,
        type: 'assistant_message',
        text: '',
        streaming: true,
        createdAt: now,
      },
    })
    if (titleChanged) {
      emitFn({
        type: 'session.meta',
        title: rec.title,
      })
    }

    let settled = false
    let accText = ''
    let commandId = ''
    let resolveDone
    const completionPromise = new Promise((resolve) => {
      resolveDone = resolve
    })

    const applyMetaFromEvent = (ev) => {
      let metaChanged = false
      if (ev.url) {
        const cleanUrl = sanitizeUrl(ev.url)
        if (cleanUrl && cleanUrl !== rec.url) {
          rec.url = cleanUrl
          metaChanged = true
        }
        const fromUrl = extractConversationIdFromUrl(cleanUrl)
        if (fromUrl) {
          rec.externalConversationId = fromUrl
          rec.isNewChat = false
        }
      }
      if (ev.conversationId && !/^(draft|web)-/.test(ev.conversationId)) {
        rec.externalConversationId = ev.conversationId
        rec.isNewChat = false
        if (!rec.url || rec.url === 'https://chatgpt.com/') {
          rec.url = `https://chatgpt.com/c/${ev.conversationId}`
          metaChanged = true
        }
      }
      if (ev.title) {
        const cleanTitle = deriveTitle(ev.title, [])
        if (cleanTitle && cleanTitle !== 'ChatGPT 网页会话' && cleanTitle !== rec.title) {
          rec.title = cleanTitle
          metaChanged = true
        }
      }
      if (ev.model && ev.model !== rec.model) {
        rec.model = ev.model
        metaChanged = true
      }
      return metaChanged
    }

    let unsubEvents = null
    let timer = null
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (unsubEvents) {
        unsubEvents()
        unsubEvents = null
      }
      this._cleanupFns.delete(cleanup)
      const active = this.activeCommands.get(convId)
      if (active && active.commandId === commandId) {
        this.activeCommands.delete(convId)
      }
    }

    const finish = (result) => {
      if (settled) return
      settled = true
      cleanup()
      resolveDone(result)
    }

    const onBridgeEvent = async (ev) => {
      if (!ev || settled) return
      if (ev.commandId && commandId && ev.commandId !== commandId) return
      if (!ev.commandId && ev.sessionId && ev.sessionId !== convId) return

      const kind = ev.event
      if (kind === 'started') {
        if (applyMetaFromEvent(ev)) {
          emitFn({
            type: 'session.meta',
            title: rec.title,
            externalUrl: rec.url,
            model: rec.model || null,
          })
        }
        return
      }

      if (kind === 'delta') {
        const metaChanged = applyMetaFromEvent(ev)
        if (typeof ev.delta === 'string' && ev.delta.length > 0) {
          accText += ev.delta
          emitFn({
            type: 'item.delta',
            turnId,
            itemId: assistantItemId,
            itemType: 'assistant_message',
            field: 'text',
            delta: ev.delta,
          })
        } else if (typeof ev.text === 'string') {
          if (ev.text.startsWith(accText)) {
            const inc = ev.text.slice(accText.length)
            if (inc) {
              accText = ev.text
              emitFn({
                type: 'item.delta',
                turnId,
                itemId: assistantItemId,
                itemType: 'assistant_message',
                field: 'text',
                delta: inc,
              })
            }
          } else if (ev.text !== accText) {
            accText = ev.text
            emitFn({
              type: 'item.upsert',
              turnId,
              item: {
                id: assistantItemId,
                type: 'assistant_message',
                text: accText,
                streaming: true,
              },
            })
          }
        }
        if (metaChanged) {
          emitFn({
            type: 'session.meta',
            title: rec.title,
            externalUrl: rec.url,
            model: rec.model || null,
          })
        }
        return
      }

      if (kind === 'completed') {
        applyMetaFromEvent(ev)
        const doneIso = new Date().toISOString()
        const finalText = typeof ev.text === 'string' && ev.text.trim() ? ev.text : accText
        if (Array.isArray(ev.messages) && ev.messages.length > 0) {
          rec.messages = normalizeMessages(ev.messages)
        } else if (finalText) {
          rec.messages.push({
            id: assistantItemId,
            role: 'assistant',
            text: finalText,
            createdAt: doneIso,
          })
        }
        rec.updatedAt = doneIso
        rec.syncedAt = doneIso
        await this._save().catch(() => {})

        emitFn({
          type: 'item.upsert',
          turnId,
          item: {
            id: assistantItemId,
            type: 'assistant_message',
            text: finalText,
            streaming: false,
            completedAt: doneIso,
          },
        })
        emitFn({
          type: 'session.meta',
          title: rec.title,
          externalUrl: rec.url,
          model: rec.model || null,
        })
        emitFn({
          type: 'turn.completed',
          turnId,
          status: 'completed',
          durationMs: Date.now() - startedMs,
        })
        finish({ turnId, commandId, status: 'completed', text: finalText })
        return
      }

      if (kind === 'human_required') {
        const reason =
          ev.error || '检测到 ChatGPT 登录过期或人机验证，请切回 Chrome 的 chatgpt.com 标签页手动完成后重试。'
        const code = ev.code || 'HUMAN_INTERVENTION_REQUIRED'
        emitFn({
          type: 'item.upsert',
          turnId,
          item: {
            id: `${turnId}-human`,
            type: 'system_notice',
            level: 'warning',
            title: '需要人工验证',
            text: reason,
          },
        })
        emitFn({
          type: 'turn.completed',
          turnId,
          status: 'failed',
          code,
          error: reason,
          durationMs: Date.now() - startedMs,
        })
        finish({ turnId, commandId, status: 'failed', code, error: reason, text: accText })
        return
      }

      if (kind === 'aborted') {
        const doneIso = new Date().toISOString()
        const partial = typeof ev.text === 'string' && ev.text ? ev.text : accText
        if (partial) {
          rec.messages.push({
            id: assistantItemId,
            role: 'assistant',
            text: partial,
            createdAt: doneIso,
          })
          rec.updatedAt = doneIso
          await this._save().catch(() => {})
          emitFn({
            type: 'item.upsert',
            turnId,
            item: {
              id: assistantItemId,
              type: 'assistant_message',
              text: partial,
              streaming: false,
              completedAt: doneIso,
            },
          })
        }
        emitFn({
          type: 'turn.completed',
          turnId,
          status: 'interrupted',
          durationMs: Date.now() - startedMs,
        })
        finish({ turnId, commandId, status: 'interrupted', text: partial })
        return
      }

      if (kind === 'failed') {
        const errMsg = ev.error || 'ChatGPT 网页端生成失败'
        emitFn({
          type: 'turn.completed',
          turnId,
          status: 'failed',
          code: ev.code || undefined,
          error: errMsg,
          durationMs: Date.now() - startedMs,
        })
        finish({ turnId, commandId, status: 'failed', code: ev.code || '', error: errMsg, text: accText })
      }
    }

    unsubEvents = this._subscribeBridgeEvents((ev) => {
      void onBridgeEvent(ev)
    })
    this._cleanupFns.add(cleanup)

    const effectiveTimeout = Math.max(2_000, Number(timeoutMs) || DEFAULT_TURN_TIMEOUT_MS)
    timer = setTimeout(() => {
      if (settled) return
      const errMsg = `等待 ChatGPT 网页回复超时 (${Math.round(effectiveTimeout / 1000)}s)`
      emitFn({
        type: 'turn.completed',
        turnId,
        status: 'failed',
        code: 'BRIDGE_TIMEOUT',
        error: errMsg,
        durationMs: Date.now() - startedMs,
      })
      finish({ turnId, commandId, status: 'failed', code: 'BRIDGE_TIMEOUT', error: errMsg, text: accText })
    }, effectiveTimeout)
    timer.unref?.()

    const targetConvId = rec.isNewChat ? '' : rec.externalConversationId || rec.conversationId
    const targetUrl = rec.url || 'https://chatgpt.com/'
    commandId = this._enqueueBridgeCommand({
      type: 'send_prompt',
      sessionId: convId,
      conversationId: targetConvId,
      url: targetUrl,
      newChat: Boolean(rec.isNewChat),
      webSelection: rec.webSelection || null,
      prompt: promptText,
    })
    this.activeCommands.set(convId, {
      commandId,
      turnId,
      conversationId: targetConvId,
      url: targetUrl,
    })

    return { turnId, commandId, completionPromise }
  }

  /**
   * Standard AgentHub provider method: validates bridge & enqueues immediately while
   * streaming live deltas asynchronously over SSE.
   */
  async sendPrompt(nativeSessionId, input = {}, opts = {}) {
    const { turnId, commandId } = await this._dispatchTurn(nativeSessionId, input, {
      timeoutMs: opts.timeoutMs || this.turnTimeoutMs,
    })
    return { turnId, commandId }
  }

  /**
   * Awaitable turn helper (also supports custom `emit` callback) for direct callers & tests.
   */
  async sendTurn(sessionId, input = {}, emit = null, opts = {}) {
    const { completionPromise } = await this._dispatchTurn(sessionId, input, {
      emit,
      timeoutMs: opts.timeoutMs || this.turnTimeoutMs,
    })
    return completionPromise
  }

  async interrupt(nativeSessionId) {
    const convId = this._resolveConversationId(nativeSessionId)
    const active = this.activeCommands.get(convId)
    if (!active) return { ok: false, sessionId: convId }
    const commandId = this._enqueueBridgeCommand({
      type: 'stop_generation',
      sessionId: convId,
      targetCommandId: active.commandId,
      conversationId: active.conversationId,
      url: active.url,
    })
    return { ok: true, sessionId: convId, commandId }
  }

  async interruptTurn(sessionId) {
    return this.interrupt(sessionId)
  }

  _resolveConversationId(rawId = '') {
    const s = String(rawId || '').trim()
    if (!s) return ''
    if (s.startsWith(`${this.id}:`)) {
      try {
        return parseSessionKey(s).nativeSessionId
      } catch {
        // Fall through
      }
    }
    return s
  }

  /**
   * Sync one or more ChatGPT Web conversations into the persistent local store.
   */
  async syncConversations(payload) {
    await this._ensureLoaded()
    const items = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.conversations)
        ? payload.conversations
        : payload && typeof payload === 'object'
          ? [payload]
          : []

    if (!items.length) {
      throw new Error('同步数据为空，至少需要 1 条 ChatGPT 会话')
    }

    const now = new Date().toISOString()
    const synced = []

    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue
      const messages = normalizeMessages(raw.messages)
      if (!messages.length) {
        throw new Error('同步的 ChatGPT 会话至少需要包含 1 条非空消息')
      }
      const cleanUrl = sanitizeUrl(raw.url || raw.externalUrl || '')
      const title = deriveTitle(raw.title, messages)
      const explicitId = this._resolveConversationId(raw.conversationId || raw.id || '')
      const incomingId = explicitId || deterministicConversationId(cleanUrl, title, messages)
      // Merge into an existing draft session if its externalConversationId matches the synced ChatGPT ID
      const existingByExternal = Object.values(this.storeData.sessions).find(
        (s) => s.externalConversationId && s.externalConversationId === incomingId,
      )
      const conversationId = existingByExternal ? existingByExternal.conversationId : incomingId
      const prev = this.storeData.sessions[conversationId]

      const record = {
        ...prev,
        conversationId,
        externalConversationId:
          existingByExternal?.externalConversationId ||
          extractConversationIdFromUrl(cleanUrl) ||
          prev?.externalConversationId ||
          (incomingId.startsWith('draft-') ? '' : incomingId),
        isNewChat: false,
        title,
        url: cleanUrl || prev?.url || '',
        model: String(raw.model || prev?.model || '').trim(),
        projectHint: String(raw.projectHint || prev?.projectHint || '').trim(),
        cwd: String(raw.cwd ?? prev?.cwd ?? '').trim(),
        createdAt: raw.createdAt || prev?.createdAt || now,
        updatedAt: raw.updatedAt || now,
        syncedAt: now,
        messages,
      }

      this.storeData.sessions[conversationId] = record
      synced.push(this._toSummary(record))
    }

    // Cap stored conversations by newest updatedAt so local store remains bounded
    const allEntries = Object.values(this.storeData.sessions)
    if (allEntries.length > MAX_STORED_CONVERSATIONS) {
      allEntries.sort(
        (a, b) => (Date.parse(b.updatedAt || b.syncedAt || 0) || 0) - (Date.parse(a.updatedAt || a.syncedAt || 0) || 0),
      )
      const nextMap = {}
      for (const keep of allEntries.slice(0, MAX_STORED_CONVERSATIONS)) {
        nextMap[keep.conversationId] = keep
      }
      this.storeData.sessions = nextMap
    }

    await this._save()
    const status = await this.getRuntimeStatus()
    this.hostApi?.emitRuntimeStatus?.('local', status)

    return {
      count: synced.length,
      synced,
      sessions: synced,
    }
  }

  /**
   * Import raw pasted Markdown/text, ChatGPT JSON export, or explicit messages.
   */
  async importText({ title = '', url = '', text = '', model = '', conversationId = '', messages = null, projectHint = '' } = {}) {
    if (Array.isArray(messages) && messages.length > 0) {
      return this.syncConversations({ conversationId, title, url, model, projectHint, messages })
    }
    const parsedList = parseImportedChatGptContent({ title, url, text, model, conversationId, projectHint })
    return this.syncConversations(parsedList)
  }

  /**
   * Search synced ChatGPT Web conversations by title, url, model, projectHint, or message body.
   */
  async searchConversations(query = '', limit = 20) {
    await this._ensureLoaded()
    const cap = Math.max(1, Math.min(100, Number(limit) || 20))
    const q = String(query || '').trim().toLowerCase()
    const tokens = q ? q.split(/\s+/).filter(Boolean) : []

    const scored = []
    for (const rec of Object.values(this.storeData.sessions)) {
      const summary = this._toSummary(rec)
      if (!tokens.length) {
        scored.push({
          ...summary,
          snippet: summary.preview,
          _score: 1,
          _ts: Date.parse(rec.updatedAt || rec.syncedAt || 0) || 0,
        })
        continue
      }

      const titleLow = (rec.title || '').toLowerCase()
      const metaLow = `${rec.url || ''} ${rec.model || ''} ${rec.projectHint || ''}`.toLowerCase()
      const messages = Array.isArray(rec.messages) ? rec.messages : []
      let matchedText = ''
      let score = 0

      for (const tok of tokens) {
        if (titleLow.includes(tok)) score += 30
        else if (metaLow.includes(tok)) score += 15
        else {
          const hitMsg = messages.find((m) => (m.text || '').toLowerCase().includes(tok))
          if (hitMsg) {
            score += 10
            if (!matchedText) {
              const idx = hitMsg.text.toLowerCase().indexOf(tok)
              const start = Math.max(0, idx - 60)
              matchedText = hitMsg.text.slice(start, start + 220).replace(/\s+/g, ' ').trim()
            }
          } else {
            score = 0
            break
          }
        }
      }

      if (score > 0) {
        scored.push({
          ...summary,
          snippet: matchedText || summary.preview,
          _score: score,
          _ts: Date.parse(rec.updatedAt || rec.syncedAt || 0) || 0,
        })
      }
    }

    scored.sort((a, b) => b._score - a._score || b._ts - a._ts)
    return scored.slice(0, cap).map(({ _score, _ts, ...item }) => item)
  }

  /**
   * Read a full synced ChatGPT Web conversation formatted cleanly as Markdown for MCP / consult context.
   */
  async readConversation(id, maxChars = DEFAULT_READ_MAX_CHARS) {
    await this._ensureLoaded()
    const convId = this._resolveConversationId(id)
    const rec = this.storeData.sessions[convId]
    if (!rec) return null

    const limit = Math.max(500, Math.min(200_000, Number(maxChars) || DEFAULT_READ_MAX_CHARS))
    const messages = Array.isArray(rec.messages) ? rec.messages : []
    const lines = [
      `# ${rec.title || 'ChatGPT 网页会话'}`,
      '',
      `- **Conversation ID**: \`${rec.conversationId}\``,
      ...(rec.url ? [`- **URL**: ${rec.url}`] : []),
      ...(rec.model ? [`- **Model**: ${rec.model}`] : []),
      ...(rec.updatedAt ? [`- **Updated At**: ${rec.updatedAt}`] : []),
      `- **Messages**: ${messages.length}`,
      '',
    ]

    for (const msg of messages) {
      const heading = msg.role === 'user' ? '### User' : msg.role === 'system' ? '### System' : '### Assistant'
      lines.push(heading, '', msg.text, '')
    }

    const fullMarkdown = lines.join('\n').trim()
    const truncated = fullMarkdown.length > limit
    const markdown = truncated ? `${fullMarkdown.slice(0, limit)}\n\n…(truncated at ${limit} chars)` : fullMarkdown

    return {
      sessionKey: makeSessionKey(this.id, 'local', rec.conversationId),
      conversationId: rec.conversationId,
      title: rec.title || 'ChatGPT 网页会话',
      url: rec.url || '',
      externalUrl: rec.url || '',
      model: rec.model || null,
      projectHint: rec.projectHint || '',
      updatedAt: rec.updatedAt || rec.syncedAt || null,
      syncedAt: rec.syncedAt || null,
      readOnly: false,
      messageCount: messages.length,
      messages,
      markdown,
      truncated,
    }
  }

  async deleteConversation(id) {
    await this._ensureLoaded()
    const convId = this._resolveConversationId(id)
    const existed = Object.prototype.hasOwnProperty.call(this.storeData.sessions, convId)
    if (existed) {
      delete this.storeData.sessions[convId]
      await this._save()
      const status = await this.getRuntimeStatus()
      this.hostApi?.emitRuntimeStatus?.('local', status)
    }
    return { ok: true, conversationId: convId, deleted: existed }
  }

  getDiagnostics() {
    const bridge = this._getBridgeState()
    return {
      file: this.file,
      syncedCount: Object.keys(this.storeData.sessions || {}).length,
      readOnly: false,
      webCompanion: true,
      bidirectionalWebBridge: true,
      bridgeConnected: bridge.bridgeConnected,
      openTabCount: bridge.openTabCount,
      extensionVersion: bridge.extensionVersion,
    }
  }
}

export function apply(ctx, config = {}) {
  const provider = new ChatGptWebProvider({
    dataDir: config.dataDir || ctx.agentHub?.dataDir || '',
  })
  ctx.effect(() => ctx.agentHub.registerProvider(provider))
}
