/**
 * UAW ChatGPT Web Companion — MV3 Background Service Worker (v0.4.0 Bidirectional Bridge)
 *
 * Security & Safety boundaries:
 * - Strictly communicates ONLY with the user's local loopback UAW Companion
 *   Bridge (`http://127.0.0.1:*` / `http://localhost:*`) using Bearer Token auth.
 * - ZERO browser cookie access, ZERO `chatgpt.com` private API calls.
 * - Routes user-initiated prompts from local UAW into the user's own Chrome
 *   `chatgpt.com` tab and relays live streaming / `human_required` events back.
 */

const EXTENSION_VERSION = '0.5.0'
const POLL_WAIT_MS = 15_000
const WATCHDOG_ALARM = 'uaw-bridge-poll-watchdog'
const CHATGPT_TAB_PATTERNS = ['https://chatgpt.com/*', 'https://chat.openai.com/*']
const CHATGPT_URL_RE = /^https:\/\/(?:chatgpt\.com|chat\.openai\.com)(?:\/|$)/i
const MENU_QUICK_CHAT = 'siling-menu-quick-chat'
const MENU_CLIP_PAGE = 'siling-menu-clip-page'
const MENU_INGEST_PAPER = 'siling-menu-ingest-paper'
const LOOKUP_CACHE_TTL_MS = 8_000
const lookupCache = new Map()

const DEFAULT_CONFIG = {
  bridgeUrl: 'http://127.0.0.1:3084',
  token: '',
  workspaceUrl: 'http://127.0.0.1:3081/#workspace=agents',
  radarAutoBadge: true,
  radarAllSites: false,
}

const STORAGE_KEYS = ['bridgeUrl', 'token', 'workspaceUrl', 'lastSync', 'radarAutoBadge', 'radarAllSites']

const bridgeRuntime = {
  polling: false,
  connected: false,
  lastPollOkAt: null,
  lastError: '',
  openTabCount: 0,
  activeCommandId: null,
  activeTabId: null,
  activeSessionId: null,
}

const connectedTabPorts = new Map()
let pollLoopSeq = 0
let activePollAbort = null

function normalizeLoopbackUrl(rawUrl, fallback) {
  const value = String(rawUrl || '').trim() || fallback
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('Bridge URL 格式无效，示例：http://127.0.0.1:3084')
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('仅允许连接本地 http://127.0.0.1 或 http://localhost Bridge')
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error('安全策略限制：仅允许同步到本地回环地址 127.0.0.1')
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
}

function normalizeWorkspaceUrl(rawUrl) {
  const value = String(rawUrl || '').trim() || DEFAULT_CONFIG.workspaceUrl
  try {
    const parsed = new URL(value)
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return parsed.toString()
    }
  } catch {
    // fallback below
  }
  return DEFAULT_CONFIG.workspaceUrl
}

function parseConversationIdFromTabUrl(urlString) {
  const raw = String(urlString || '').trim()
  const m = raw.match(/\/(?:g\/[^/?#]+\/)?c\/([a-zA-Z0-9_-]+)/)
  return m && m[1] ? m[1] : ''
}

function isEmptyHomeChatUrl(urlString) {
  try {
    const parsed = new URL(String(urlString || ''))
    if (!/^(?:chatgpt\.com|chat\.openai\.com)$/i.test(parsed.hostname)) return false
    const path = parsed.pathname.replace(/\/+$/, '')
    return path === ''
  } catch {
    return false
  }
}

function cleanTabTitle(rawTitle) {
  return String(rawTitle || '')
    .replace(/\s*(?:\||-|—|–|·)\s*ChatGPT\s*$/i, '')
    .trim()
}

async function loadStoredState() {
  const raw = await chrome.storage.local.get(STORAGE_KEYS)
  return {
    bridgeUrl: raw.bridgeUrl || DEFAULT_CONFIG.bridgeUrl,
    token: raw.token || DEFAULT_CONFIG.token,
    workspaceUrl: raw.workspaceUrl || DEFAULT_CONFIG.workspaceUrl,
    lastSync: raw.lastSync || null,
    radarAutoBadge: raw.radarAutoBadge !== false,
    radarAllSites: Boolean(raw.radarAllSites),
  }
}

async function saveConfig(patch = {}) {
  const current = await loadStoredState()
  const bridgeUrl = normalizeLoopbackUrl(
    patch.bridgeUrl !== undefined ? patch.bridgeUrl : current.bridgeUrl,
    DEFAULT_CONFIG.bridgeUrl,
  )
  const token = String(patch.token !== undefined ? patch.token : current.token).trim()
  const workspaceUrl = normalizeWorkspaceUrl(
    patch.workspaceUrl !== undefined ? patch.workspaceUrl : current.workspaceUrl,
  )
  const radarAutoBadge =
    typeof patch.radarAutoBadge === 'boolean' ? patch.radarAutoBadge : current.radarAutoBadge
  const radarAllSites =
    typeof patch.radarAllSites === 'boolean' ? patch.radarAllSites : current.radarAllSites
  await chrome.storage.local.set({ bridgeUrl, token, workspaceUrl, radarAutoBadge, radarAllSites })
  lookupCache.clear()
  void ensurePollLoop(true)
  return { bridgeUrl, token, workspaceUrl, lastSync: current.lastSync, radarAutoBadge, radarAllSites }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000, externalController = null) {
  const controller = externalController || new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function listOpenChatGptTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_PATTERNS })
    const normalized = (tabs || [])
      .filter((t) => t && typeof t.id === 'number' && typeof t.url === 'string')
      .map((t) => ({
        tabId: t.id,
        url: t.url,
        conversationId: parseConversationIdFromTabUrl(t.url),
        title: cleanTabTitle(t.title || ''),
        hasComposer: true,
        busy: bridgeRuntime.activeTabId === t.id,
      }))
    bridgeRuntime.openTabCount = normalized.length
    return normalized
  } catch {
    return []
  }
}

function sendTabMessage(tabId, payload) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, payload, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message))
        return
      }
      resolve(response)
    })
  })
}

async function waitForTabComplete(tabId, timeoutMs = 15_000) {
  try {
    const existing = await chrome.tabs.get(tabId)
    if (existing && existing.status === 'complete') return existing
  } catch {
    return null
  }

  return new Promise((resolve) => {
    let settled = false
    const finish = (tab) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(onUpdated)
      resolve(tab)
    }

    const onUpdated = (updatedId, changeInfo, tab) => {
      if (updatedId === tabId && changeInfo.status === 'complete') {
        finish(tab)
      }
    }

    const timer = setTimeout(async () => {
      try {
        const current = await chrome.tabs.get(tabId)
        finish(current)
      } catch {
        finish(null)
      }
    }, timeoutMs)

    chrome.tabs.onUpdated.addListener(onUpdated)
  })
}

async function ensureContentScriptReady(tabId) {
  try {
    const ping = await sendTabMessage(tabId, { type: 'UAW_PING' })
    if (ping && ping.ok && ping.version === EXTENSION_VERSION) {
      return true
    }
  } catch {
    // needs injection
  }

  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
    return false
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js', 'web-controls.js'],
    })
    await delay(150)
    const verify = await sendTabMessage(tabId, { type: 'UAW_PING' })
    return Boolean(verify && verify.ok)
  } catch {
    return false
  }
}

async function postCompanionEvent(payload) {
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'Missing event payload' }

  const terminalEvents = new Set(['completed', 'failed', 'aborted', 'human_required'])
  if (
    terminalEvents.has(payload.event) &&
    payload.commandId &&
    bridgeRuntime.activeCommandId === payload.commandId
  ) {
    bridgeRuntime.activeCommandId = null
    bridgeRuntime.activeTabId = null
    bridgeRuntime.activeSessionId = null
  }

  let state
  try {
    state = await loadStoredState()
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) }
  }

  const token = String(state.token || '').trim()
  if (!token) return { ok: false, error: 'Bearer Token 未配置' }

  let bridgeUrl
  try {
    bridgeUrl = normalizeLoopbackUrl(state.bridgeUrl, DEFAULT_CONFIG.bridgeUrl)
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) }
  }

  try {
    const res = await fetchWithTimeout(
      `${bridgeUrl}/companion/chatgpt/event`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      },
      10_000,
    )
    return { ok: res.ok, status: res.status }
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) }
  }
}

async function resolveTargetTabForSend(command) {
  const openTabs = await listOpenChatGptTabs()
  const convId = String(command.conversationId || '').trim()
  const requestedUrl = String(command.url || '').trim()
  const isRealConvId = Boolean(convId && !convId.startsWith('draft-') && !convId.startsWith('web-'))

  // 1. Exact open conversation tab match
  if (isRealConvId) {
    const matched = openTabs.find((t) => t.conversationId === convId)
    if (matched) return matched.tabId
  }

  // 2. Explicit new chat: reuse idle empty https://chatgpt.com/ tab or open a fresh tab
  if (command.newChat) {
    const idleHome = openTabs.find((t) => !t.busy && isEmptyHomeChatUrl(t.url))
    if (idleHome) return idleHome.tabId
    const created = await chrome.tabs.create({ url: 'https://chatgpt.com/', active: false })
    if (created && typeof created.id === 'number') {
      await waitForTabComplete(created.id, 15_000)
      return created.id
    }
  }

  // 3. Specific ChatGPT conversation URL
  if (requestedUrl && CHATGPT_URL_RE.test(requestedUrl)) {
    const exactUrlTab = openTabs.find((t) => t.url === requestedUrl)
    if (exactUrlTab) return exactUrlTab.tabId
    const targetUrl =
      isRealConvId && !requestedUrl.includes('/c/')
        ? `https://chatgpt.com/c/${convId}`
        : requestedUrl
    const created = await chrome.tabs.create({ url: targetUrl, active: false })
    if (created && typeof created.id === 'number') {
      await waitForTabComplete(created.id, 15_000)
      return created.id
    }
  }

  // 4. Fallback: open newChat URL or reuse an open ChatGPT tab
  if (isRealConvId) {
    const created = await chrome.tabs.create({ url: `https://chatgpt.com/c/${convId}`, active: false })
    if (created && typeof created.id === 'number') {
      await waitForTabComplete(created.id, 15_000)
      return created.id
    }
  }

  if (openTabs.length > 0) {
    const idle = openTabs.find((t) => !t.busy) || openTabs[0]
    return idle.tabId
  }

  const created = await chrome.tabs.create({ url: 'https://chatgpt.com/', active: false })
  if (created && typeof created.id === 'number') {
    await waitForTabComplete(created.id, 15_000)
    return created.id
  }
  return null
}

async function handleBridgeCommand(command) {
  if (!command || typeof command !== 'object') return
  const type = String(command.type || '').trim()
  const commandId = String(command.commandId || '')
  const sessionId = String(command.sessionId || '')

  if (type === 'web_control') {
    try {
      if (Date.now() >= command.deadline) throw new Error('网页操作已过期')
      if (!command.newChat && !command.conversationId) throw new Error('缺少目标网页会话 ID')
      const tabId = await resolveTargetTabForSend(command)
      if (!(await ensureContentScriptReady(tabId))) throw new Error('无法连接 ChatGPT 网页')
      const res = await sendTabMessage(tabId, { ...command, type: 'UAW_WEB_CONTROL' })
      if (!res?.ok) throw new Error(res?.error || '网页未确认操作')
      await postCompanionEvent({ commandId, sessionId, event: 'control_result', config: res.config })
    } catch (err) {
      await postCompanionEvent({ commandId, sessionId, event: 'control_result', error: err.message })
    }
    return
  }

  if (type === 'send_prompt') {
    bridgeRuntime.activeCommandId = commandId
    bridgeRuntime.activeSessionId = sessionId

    try {
      const tabId = await resolveTargetTabForSend(command)
      if (typeof tabId !== 'number') {
        throw new Error('无法准备 ChatGPT 标签页，请在 Chrome 中打开 https://chatgpt.com/ 后重试。')
      }

      const ready = await ensureContentScriptReady(tabId)
      if (!ready) {
        throw new Error('ChatGPT 标签页内容脚本未就绪，请刷新 chatgpt.com 页面后重试。')
      }

      if (command.webSelection) {
        const res = await sendTabMessage(tabId, { ...command, type: 'UAW_WEB_CONTROL', action: 'configure',
          deadline: Date.now() + 25000, patch: command.webSelection })
        if (!res?.ok) throw new Error(res?.error || '无法应用网页模型配置')
      }
      bridgeRuntime.activeTabId = tabId
      const ack = await sendTabMessage(tabId, {
        type: 'UAW_SEND_PROMPT',
        commandId,
        sessionId,
        prompt: String(command.prompt || ''),
      })

      if (!ack || !ack.ok) {
        throw new Error((ack && ack.error) || 'ChatGPT 页面未能接收发送指令')
      }
    } catch (err) {
      await postCompanionEvent({
        commandId,
        sessionId,
        event: 'failed',
        code: 'BRIDGE_DISPATCH_FAILED',
        error: err && err.message ? err.message : String(err),
      })
    }
    return
  }

  if (type === 'stop_generation') {
    const targetCommandId = String(command.targetCommandId || bridgeRuntime.activeCommandId || commandId)
    let tabId = bridgeRuntime.activeTabId
    if (typeof tabId !== 'number' && command.conversationId) {
      const openTabs = await listOpenChatGptTabs()
      const hit = openTabs.find((t) => t.conversationId === command.conversationId)
      if (hit) tabId = hit.tabId
    }

    if (typeof tabId === 'number') {
      try {
        await sendTabMessage(tabId, {
          type: 'UAW_STOP_GENERATION',
          commandId: targetCommandId,
          sessionId: sessionId || bridgeRuntime.activeSessionId || '',
        })
        return
      } catch {
        // fall through to aborted event
      }
    }

    await postCompanionEvent({
      commandId: targetCommandId,
      sessionId: sessionId || bridgeRuntime.activeSessionId || '',
      event: 'aborted',
      text: '',
    })
    return
  }

  if (type === 'sync_now') {
    try {
      const openTabs = await listOpenChatGptTabs()
      let tab = null
      if (command.conversationId) {
        tab = openTabs.find((t) => t.conversationId === command.conversationId) || null
      }
      if (!tab && openTabs.length > 0) {
        tab = openTabs[0]
      }
      if (!tab) return
      const ready = await ensureContentScriptReady(tab.tabId)
      if (!ready) return
      const extracted = await sendTabMessage(tab.tabId, { type: 'UAW_EXTRACT_CHAT' })
      if (extracted && extracted.ok && extracted.conversation && extracted.conversation.messages?.length) {
        await syncConversation(extracted.conversation)
      }
    } catch {
      // ignore passive sync errors
    }
  }
}

async function ensurePollLoop(forceRestart = false) {
  if (bridgeRuntime.polling && !forceRestart) return

  pollLoopSeq += 1
  const mySeq = pollLoopSeq
  if (activePollAbort) {
    try {
      activePollAbort.abort()
    } catch {
      // ignore
    }
    activePollAbort = null
  }

  bridgeRuntime.polling = true
  bridgeRuntime.connected = false
  let handshakePending = true
  let backoffMs = 1500

  while (mySeq === pollLoopSeq) {
    let state
    try {
      state = await loadStoredState()
    } catch {
      await delay(2000)
      continue
    }

    if (mySeq !== pollLoopSeq) return
    const token = String(state.token || '').trim()
    if (!token) {
      bridgeRuntime.polling = false
      bridgeRuntime.connected = false
      bridgeRuntime.lastError = 'Bearer Token 未配置'
      return
    }

    let bridgeUrl
    try {
      bridgeUrl = normalizeLoopbackUrl(state.bridgeUrl, DEFAULT_CONFIG.bridgeUrl)
    } catch (err) {
      bridgeRuntime.polling = false
      bridgeRuntime.connected = false
      bridgeRuntime.lastError = err && err.message ? err.message : String(err)
      return
    }

    const tabs = await listOpenChatGptTabs()
    if (mySeq !== pollLoopSeq) return
    const controller = new AbortController()
    activePollAbort = controller

    try {
      const res = await fetchWithTimeout(
        `${bridgeUrl}/companion/chatgpt/poll`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            waitMs: handshakePending ? 0 : POLL_WAIT_MS,
            tabs,
            extensionVersion: EXTENSION_VERSION,
          }),
        },
        POLL_WAIT_MS + 10_000,
        controller,
      )

      if (mySeq !== pollLoopSeq) return

      if (res.status === 401 || res.status === 403) {
        bridgeRuntime.connected = false
        bridgeRuntime.lastError = 'Token 鉴权失败（401）'
        await delay(10_000)
        continue
      }

      if (!res.ok) {
        bridgeRuntime.connected = false
        bridgeRuntime.lastError = `Bridge Poll 返回 HTTP ${res.status}`
        await delay(backoffMs)
        backoffMs = Math.min(5000, backoffMs * 2)
        continue
      }

      const data = await res.json()
      if (mySeq !== pollLoopSeq) return
      handshakePending = false
      bridgeRuntime.connected = true
      bridgeRuntime.lastPollOkAt = new Date().toISOString()
      bridgeRuntime.lastError = ''
      backoffMs = 1500

      if (data && data.command) {
        void handleBridgeCommand(data.command)
        await delay(40)
      } else {
        await delay(80)
      }
    } catch {
      if (mySeq !== pollLoopSeq) return
      bridgeRuntime.connected = false
      bridgeRuntime.lastError = `无法连接本地 UAW Bridge（${bridgeUrl}）`
      await delay(backoffMs)
      backoffMs = Math.min(5000, Math.round(backoffMs * 1.6))
    } finally {
      if (activePollAbort === controller) {
        activePollAbort = null
      }
    }
  }
}

async function testConnection(override = null) {
  const seq = pollLoopSeq
  const state = await loadStoredState()
  const bridgeUrl = normalizeLoopbackUrl(
    override && override.bridgeUrl !== undefined ? override.bridgeUrl : state.bridgeUrl,
    DEFAULT_CONFIG.bridgeUrl,
  )
  const token = String(
    override && override.token !== undefined ? override.token : state.token,
  ).trim()

  if (!token) {
    return {
      ok: false,
      status: 401,
      error: '请先填写 UAW Companion Bearer Token（可在 Siling 设置 → 协作与扩展 一键复制）',
    }
  }

  let res
  try {
    res = await fetchWithTimeout(`${bridgeUrl}/companion/health`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    })
  } catch (err) {
    const isAbort = err && err.name === 'AbortError'
    return {
      ok: false,
      status: 0,
      error: isAbort
        ? `连接超时：${bridgeUrl} 未在 8 秒内响应`
        : `无法连接本地 UAW Bridge（${bridgeUrl}），请确认 UAW 已启动`,
    }
  }

  let body = null
  try {
    body = await res.json()
  } catch {
    body = null
  }

  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      status: res.status,
      error: 'Token 鉴权失败（401），请从 Siling 设置页重新复制连接配置',
    }
  }

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: (body && body.error) || `Bridge 返回错误 HTTP ${res.status}`,
    }
  }

  void ensurePollLoop(false)
  if (seq === pollLoopSeq && bridgeUrl === state.bridgeUrl && token === state.token) {
    bridgeRuntime.connected = true
    bridgeRuntime.lastError = ''
  }

  return {
    ok: true,
    status: res.status,
    health: body || { ok: true },
    bridgeUrl,
  }
}

async function syncConversation(conversation, options = {}) {
  const state = await loadStoredState()
  const bridgeUrl = normalizeLoopbackUrl(state.bridgeUrl, DEFAULT_CONFIG.bridgeUrl)
  const token = String(state.token || '').trim()

  if (!token) {
    return {
      ok: false,
      status: 401,
      error: '未配置 Bearer Token，请先点击扩展图标粘贴 UAW 连接配置',
    }
  }

  if (!conversation || !Array.isArray(conversation.messages) || conversation.messages.length === 0) {
    return {
      ok: false,
      status: 400,
      error: '当前页面未提取到有效的 ChatGPT 对话消息',
    }
  }

  let res
  try {
    res = await fetchWithTimeout(
      `${bridgeUrl}/companion/chatgpt/sync`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(conversation),
      },
      12_000,
    )
  } catch (err) {
    const isAbort = err && err.name === 'AbortError'
    return {
      ok: false,
      status: 0,
      error: isAbort
        ? '同步请求超时，请检查本地 UAW 服务状态'
        : `无法连接本地 UAW Bridge（${bridgeUrl}），请确认 UAW 正在运行`,
    }
  }

  let data = null
  try {
    data = await res.json()
  } catch {
    data = null
  }

  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      status: res.status,
      error: 'Bearer Token 无效（401），请从 Siling 设置页重新复制配置',
    }
  }

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: (data && data.error) || `同步失败（HTTP ${res.status}）`,
    }
  }

  const syncedItem = Array.isArray(data && data.synced) ? data.synced[0] : (data && data.synced) || null
  const lastSync = {
    conversationId: conversation.conversationId,
    sessionKey: (syncedItem && syncedItem.sessionKey) || `chatgpt-web:local:${conversation.conversationId}`,
    title: conversation.title || 'ChatGPT 网页会话',
    url: conversation.url || '',
    model: conversation.model || '',
    messageCount: conversation.messages.length,
    syncedAt: new Date().toISOString(),
  }

  await chrome.storage.local.set({ lastSync })

  if (options.openWorkspace) {
    const targetUrl = normalizeWorkspaceUrl(state.workspaceUrl)
    try {
      await chrome.tabs.create({ url: targetUrl })
    } catch {
      // ignore tab open error
    }
  }

  return {
    ok: true,
    status: res.status,
    result: data,
    lastSync,
  }
}

// ── Full-Web Upstream Companion Helpers ──

function workspaceOriginFromState(state) {
  try {
    const parsed = new URL(normalizeWorkspaceUrl(state.workspaceUrl))
    return parsed.origin
  } catch {
    return 'http://127.0.0.1:3081'
  }
}

async function postCompanionWeb(endpoint, payload = {}, timeoutMs = 15_000) {
  const state = await loadStoredState()
  const token = String(state.token || '').trim()
  if (!token) {
    return { ok: false, error: '尚未配置 Bearer Token，请先在扩展弹窗粘贴 Siling 配置' }
  }
  let bridgeUrl
  try {
    bridgeUrl = normalizeLoopbackUrl(state.bridgeUrl, DEFAULT_CONFIG.bridgeUrl)
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) }
  }
  try {
    const res = await fetchWithTimeout(
      `${bridgeUrl}${endpoint}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload || {}),
      },
      timeoutMs,
    )
    const data = await res.json().catch(() => ({}))
    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: res.status, error: 'Bearer Token 无效（401），请重新从 Siling 设置复制配置' }
    }
    if (!res.ok) {
      return { ok: false, status: res.status, error: (data && data.error) || `请求失败（HTTP ${res.status}）` }
    }
    return { ...data, ok: data.ok !== false }
  } catch (err) {
    const isAbort = err && err.name === 'AbortError'
    return {
      ok: false,
      error: isAbort
        ? '请求超时，请检查本地 Siling 工作台状态'
        : `无法连接本地 Siling Bridge（${bridgeUrl}）`,
    }
  }
}

async function lookupWebTarget(payload = {}, { force = false } = {}) {
  const cacheKey = `${payload.url || ''}|${payload.arxivId || ''}|${payload.doi || ''}`
  if (!force && cacheKey && lookupCache.has(cacheKey)) {
    const cached = lookupCache.get(cacheKey)
    if (Date.now() - cached.at < LOOKUP_CACHE_TTL_MS) {
      return cached.result
    }
  }
  const result = await postCompanionWeb('/companion/web/lookup', payload, 8_000)
  if (result && result.ok && cacheKey) {
    lookupCache.set(cacheKey, { at: Date.now(), result })
    if (lookupCache.size > 60) {
      const oldest = lookupCache.keys().next().value
      if (oldest) lookupCache.delete(oldest)
    }
  }
  return result
}

async function openSilingHash(hash = '#workspace=library') {
  const cleanHash = String(hash || '#workspace=library').startsWith('#')
    ? String(hash)
    : `#${String(hash)}`
  const res = await postCompanionWeb('/companion/web/open', { hash: cleanHash }, 5_000)
  if (res && res.ok && res.mode === 'native') {
    return res
  }
  const state = await loadStoredState()
  const origin = workspaceOriginFromState(state)
  const targetUrl = `${origin}/${cleanHash}`
  try {
    await chrome.tabs.create({ url: targetUrl })
  } catch {
    // ignore
  }
  return { ok: true, mode: 'web', url: targetUrl }
}

async function sendWebToQuickChat(payload = {}) {
  const res = await postCompanionWeb('/companion/web/quick-chat', payload, 12_000)
  if (res && res.ok && res.mode === 'web' && res.openQuery) {
    const state = await loadStoredState()
    const origin = workspaceOriginFromState(state)
    const targetUrl = `${origin}/${res.openQuery}`
    try {
      await chrome.tabs.create({ url: targetUrl })
    } catch {
      // ignore
    }
    return { ...res, url: targetUrl }
  }
  return res
}

async function extractPageFromTab(tabId, mode = 'auto') {
  try {
    const res = await sendTabMessage(tabId, { type: 'SILING_EXTRACT_PAGE', mode })
    if (res && res.ok) return res
  } catch {
    // inject lazily on tabs opened before extension reload
  }
  if (chrome.scripting && typeof chrome.scripting.executeScript === 'function') {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['web-extractor.js', 'web-radar.js'],
      })
      await delay(80)
      const retry = await sendTabMessage(tabId, { type: 'SILING_EXTRACT_PAGE', mode })
      if (retry && retry.ok) return retry
    } catch {
      // ignore injection error on restricted pages (chrome://, PDF viewer, etc.)
    }
  }
  try {
    const tab = await chrome.tabs.get(tabId)
    return {
      ok: true,
      url: tab.url || '',
      title: tab.title || '',
      text: tab.url ? `${tab.title || ''}\n${tab.url}`.trim() : '',
      html: '',
      mode: 'fallback',
    }
  } catch {
    return { ok: false, error: '无法读取当前标签页内容' }
  }
}

function installContextMenus() {
  if (!chrome.contextMenus || typeof chrome.contextMenus.create !== 'function') return
  try {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: MENU_QUICK_CHAT,
        title: 'Siling · 带此内容问随心聊',
        contexts: ['page', 'selection', 'link'],
      })
      chrome.contextMenus.create({
        id: MENU_CLIP_PAGE,
        title: 'Siling · 收入随手剪藏',
        contexts: ['page', 'selection', 'link'],
      })
      chrome.contextMenus.create({
        id: MENU_INGEST_PAPER,
        title: 'Siling · 送进论文待读并自动解析',
        contexts: ['page', 'link'],
      })
    })
  } catch {
    // ignore context menu setup errors
  }
}

if (chrome.contextMenus && chrome.contextMenus.onClicked) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (!tab || typeof tab.id !== 'number') return
    ;(async () => {
      try {
        if (info.menuItemId === MENU_INGEST_PAPER) {
          const targetUrl = info.linkUrl || info.pageUrl || tab.url || ''
          const extracted = info.linkUrl ? { url: targetUrl, title: '' } : await extractPageFromTab(tab.id, 'article')
          await postCompanionWeb(
            '/companion/web/ingest-paper',
            {
              url: info.linkUrl || extracted.url || targetUrl,
              pdfUrl: info.linkUrl ? '' : extracted.pdfUrl || '',
              arxivId: info.linkUrl ? '' : extracted.arxivId || '',
              doi: info.linkUrl ? '' : extracted.doi || '',
              title: info.linkUrl ? '' : extracted.title || tab.title || '',
              authors: extracted.authors || [],
              abstract: extracted.abstract || '',
              process: true,
              addToQueue: true,
            },
            180_000,
          )
          lookupCache.clear()
          try {
            await sendTabMessage(tab.id, { type: 'SILING_RADAR_REFRESH' })
          } catch {
            // ignore
          }
          return
        }

        const preferSelection = Boolean(info.selectionText && info.selectionText.trim())
        const extracted = await extractPageFromTab(tab.id, preferSelection ? 'selection' : 'auto')
        const payload = {
          url: info.linkUrl || extracted.url || info.pageUrl || tab.url || '',
          title: extracted.title || tab.title || '',
          html: extracted.html || '',
          text: extracted.text || info.selectionText || info.linkUrl || '',
        }
        if (info.menuItemId === MENU_QUICK_CHAT) {
          await sendWebToQuickChat(payload)
        } else if (info.menuItemId === MENU_CLIP_PAGE) {
          await postCompanionWeb('/companion/web/clip', payload, 15_000)
        }
      } catch {
        // ignore background menu error
      }
    })()
  })
}

function ensureWatchdogAlarm() {
  try {
    if (chrome.alarms && typeof chrome.alarms.create === 'function') {
      chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 })
    }
  } catch {
    // ignore
  }
}

if (chrome.runtime && chrome.runtime.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    installContextMenus()
    ensureWatchdogAlarm()
    void ensurePollLoop(true)
  })
}

if (chrome.runtime && chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    installContextMenus()
    ensureWatchdogAlarm()
    void ensurePollLoop(true)
  })
}

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === WATCHDOG_ALARM) {
      void ensurePollLoop(false)
    }
  })
}

if (chrome.runtime && chrome.runtime.onConnect) {
  chrome.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== 'uaw-chatgpt-tab') return
    const tabId = port.sender && port.sender.tab ? port.sender.tab.id : null
    if (typeof tabId === 'number') {
      connectedTabPorts.set(tabId, port)
    }

    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'UAW_STREAM_EVENT' && msg.payload) {
        void postCompanionEvent(msg.payload)
      } else if (msg.type === 'UAW_KEEPALIVE') {
        void ensurePollLoop(false)
      }
    })

    port.onDisconnect.addListener(() => {
      if (typeof tabId === 'number' && connectedTabPorts.get(tabId) === port) {
        connectedTabPorts.delete(tabId)
      }
    })

    void ensurePollLoop(false)
  })
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false

  ;(async () => {
    try {
      switch (message.type) {
        case 'UAW_GET_CONFIG': {
          const state = await loadStoredState()
          sendResponse({ ok: true, ...state, extensionVersion: EXTENSION_VERSION })
          return
        }
        case 'UAW_SAVE_CONFIG': {
          const saved = await saveConfig(message.config || message)
          sendResponse({ ok: true, ...saved, extensionVersion: EXTENSION_VERSION })
          return
        }
        case 'UAW_TEST_CONNECTION': {
          const result = await testConnection(message.config || null)
          sendResponse(result)
          return
        }
        case 'UAW_SYNC_CONVERSATION': {
          const conversation = message.conversation || message.payload
          const result = await syncConversation(conversation, {
            openWorkspace: Boolean(message.openWorkspace),
          })
          sendResponse(result)
          return
        }
        case 'UAW_STREAM_EVENT': {
          const relayed = await postCompanionEvent(message.payload)
          sendResponse(relayed)
          return
        }
        case 'SILING_WEB_LOOKUP': {
          const res = await lookupWebTarget(message.payload || {}, { force: Boolean(message.force) })
          sendResponse(res)
          return
        }
        case 'SILING_WEB_CLIP': {
          const res = await postCompanionWeb('/companion/web/clip', message.payload || {}, 15_000)
          sendResponse(res)
          return
        }
        case 'SILING_WEB_QUICK_CHAT': {
          const res = await sendWebToQuickChat(message.payload || {})
          sendResponse(res)
          return
        }
        case 'SILING_WEB_INGEST_PAPER': {
          const res = await postCompanionWeb('/companion/web/ingest-paper', message.payload || {}, 180_000)
          if (res && res.ok) lookupCache.clear()
          sendResponse(res)
          return
        }
        case 'SILING_WEB_OPEN_WORKSPACE': {
          const res = await openSilingHash(message.hash || '#workspace=library')
          sendResponse(res)
          return
        }
        case 'UAW_GET_STATUS': {
          const openTabs = await listOpenChatGptTabs()
          void ensurePollLoop(false)
          sendResponse({
            ok: true,
            polling: bridgeRuntime.polling,
            connected: bridgeRuntime.connected,
            openTabCount: openTabs.length,
            openTabs,
            activeCommandId: bridgeRuntime.activeCommandId,
            extensionVersion: EXTENSION_VERSION,
            lastPollOkAt: bridgeRuntime.lastPollOkAt,
            lastError: bridgeRuntime.lastError,
          })
          return
        }
        default:
          sendResponse({ ok: false, error: `未知消息类型: ${message.type}` })
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err && err.message ? err.message : String(err),
      })
    }
  })()

  return true
})

ensureWatchdogAlarm()
void ensurePollLoop(false)
