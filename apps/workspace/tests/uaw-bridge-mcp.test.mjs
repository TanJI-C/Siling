import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { AgentHub } from '../agent-hub/hub.mjs'
import { CompanionServer } from '../agent-hub/companion-server.mjs'
import { discoverCompanionConnection, handleJsonRpcMessage } from '../agent-hub/cross-agent-mcp.mjs'
import { ChatGptWebProvider } from '../agent-plugins/chatgpt-web/index.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const WORKSPACE_DIR = resolve(__dirname, '..')
const EXT_DIR = join(WORKSPACE_DIR, '..', 'browser-extension')
const MCP_SCRIPT = join(WORKSPACE_DIR, 'agent-hub', 'cross-agent-mcp.mjs')

test('ChatGPT native controls correlate acknowledgements, preserve records on failure and retain applied config', async () => {
  const ctx = await setupCompanionHarness()
  const { hub, info, chatgptProvider } = ctx
  const id = 'native-control-fixture'
  const key = 'chatgpt-web:local:' + id
  const config = { current: { model: 'GPT-6.2', effort: '2' }, models: [{ id: 'GPT-6.2', label: 'GPT-6.2' }], efforts: [{ id: '2', label: '高' }] }
  const post = async (route, body) => {
    const res = await fetch(info.url + '/companion/chatgpt/' + route, {
      method: 'POST', headers: { Authorization: 'Bearer ' + info.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.equal(res.status, 200)
    return res.json()
  }
  const poll = (waitMs = 0) => post('poll', { waitMs, extensionVersion: '0.4.0' })
  async function ack(action, fields = {}) {
    const { command } = await poll(1000)
    assert.equal(command.type, 'web_control')
    assert.equal(command.action, action)
    assert.equal(command.conversationId, id)
    const ev = { sessionId: id, commandId: command.commandId, event: 'control_result' }
    await post('event', { ...ev, sessionId: 'another-session', error: 'wrong session' })
    await post('event', { ...ev, ...fields })
  }
  try {
    await poll()
    const snapshot = { conversationId: id, url: 'https://chatgpt.com/c/' + id, messages: [{role:'user', text:'fixture'}] }
    await chatgptProvider.syncConversations(snapshot)
    const applying = hub.updateConfig('chatgpt-web', { model: 'GPT-6.2' }, 'local', key)
    await ack('configure', { config })
    assert.deepEqual(await applying, config)
    await chatgptProvider.syncConversations(snapshot)
    assert.deepEqual((await chatgptProvider.loadSession(id)).config, config)

    const archiving = hub.updateSessionMeta({ sessionKey: key, archived: true })
    await ack('archive')
    await archiving
    assert.equal((await chatgptProvider.loadSession(id)).archivedNative, true)

    const failed = assert.rejects(hub.deleteChatGptConversation(key), /未确认/)
    await ack('delete', { error: '未确认' })
    await failed
    assert.equal((await chatgptProvider.loadSession(id)).nativeSessionId, id)
    const deleting = hub.deleteChatGptConversation(key)
    await ack('delete')
    assert.equal((await deleting).deleted, true)
    await assert.rejects(chatgptProvider.loadSession(id), /未找到/)
  } finally { await ctx.cleanup() }
})

test('ChatGPT page delete checks conversation identity and expiry, preserves files, and waits for native success', async () => {
  const src = await readFile(join(EXT_DIR, 'web-controls.js'), 'utf8')
  let handler, menuOpen = false, dialogOpen = false, fileChecked = true, deletions = 0, removed = false
  const el = (text = '', attrs = {}) => ({
    innerText: text, matches: () => false, checkVisibility: () => true, querySelector: () => null,
    getAttribute: name => attrs[name] ?? null,
  })
  const loc = { pathname: '/c/test-delete' }
  const file = { ...el('', { 'aria-label': '同时删除在此聊天中上传或创建的文件' }),
    getAttribute: k => k === 'aria-checked' ? String(fileChecked) : k === 'aria-label' ? '同时删除在此聊天中上传或创建的文件' : null,
    click: () => { fileChecked = !fileChecked },
  }
  const success = el('聊天已删除')
  const confirm = { ...el('删除聊天'), click: () => { assert.equal(fileChecked, false); deletions++; removed = true; dialogOpen = false } }
  const dialog = { ...el(), querySelectorAll: s => s === 'button' ? [confirm] : [file] }
  const option = { ...el('删除'), click: () => { menuOpen = false; dialogOpen = true } }
  const menu = { ...el(), id: 'menu', querySelectorAll: () => [option] }
  const trigger = { ...el('', { 'aria-label': '聊天操作', 'aria-controls': 'menu' }), dispatchEvent: () => { menuOpen = true } }
  const main = { ...el(), querySelectorAll: s => s.includes('header') ? [trigger] : [] }
  const document = { querySelectorAll(s) {
    if (s === 'main') return [main]
    if (s === '[role="menu"]') return menuOpen ? [menu] : []
    if (s.startsWith('[role="dialog"]')) return dialogOpen ? [dialog] : []
    if (s.startsWith('[role="status"]')) return removed ? [success] : []
    return []
  } }
  vm.runInNewContext(src, { chrome: { runtime: { onMessage: { addListener: fn => { handler = fn } } } },
    location: loc, document, KeyboardEvent: class {}, URL, setTimeout })
  const run = async overrides => {
    const response = await new Promise(resolve => handler({ type: 'UAW_WEB_CONTROL', action: 'delete', conversationId: 'test-delete',
      deadline: Date.now() + 10000, ...overrides }, null, resolve))
    await new Promise(resolve => setImmediate(resolve))
    return response
  }
  assert.match((await run({ conversationId: 'other-chat' })).error, /会话与目标不符/)
  assert.match((await run({ deadline: 0 })).error, /过期/)
  assert.equal(deletions, 0)
  assert.equal((await run({})).ok, true)
  assert.equal(deletions, 1)
})

function createMockConsultProvider(id, overrides = {}) {
  const sessions = new Map()
  const receivedPrompts = []
  let hostApi = null

  return {
    id,
    name: overrides.name || `Mock ${id}`,
    shortName: overrides.shortName || id,
    protocol: 'mock/1.0',
    receivedPrompts,
    capabilities: {
      sessionList: true,
      sessionResume: true,
      sessionArchive: 'overlay',
      streaming: true,
      modelSelection: true,
      sandboxSelection: true,
      ...(overrides.capabilities || {}),
    },
    init(api) {
      hostApi = api
    },
    async getRuntimeStatus() {
      return { state: 'ready', available: true, authenticated: true, version: '1.0.0' }
    },
    async getConfig() {
      return {
        source: `mock:${id}`,
        current: { model: `${id}-fast`, effort: 'medium', mode: 'read-only' },
        models: [
          { id: `${id}-fast`, name: `${id} Fast` },
          { id: `${id}-pro`, name: `${id} Pro` },
        ],
        efforts: [
          { id: 'low', label: 'Low' },
          { id: 'medium', label: 'Medium' },
          { id: 'high', label: 'High' },
        ],
        modes: [{ id: 'read-only', name: 'Read Only' }],
        sandboxes: [{ id: 'read-only', name: 'Read Only' }],
      }
    },
    async listSessions() {
      return [...sessions.values()]
    },
    async createSession({ cwd, title, model, effort }) {
      const nativeSessionId = `mock-${id}-${sessions.size + 1}`
      const detail = {
        nativeSessionId,
        title: title || `Consult ${nativeSessionId}`,
        cwd: cwd || '',
        model: model || `${id}-fast`,
        effort: effort || 'medium',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'idle',
        turns: [],
        config: await this.getConfig(),
      }
      sessions.set(nativeSessionId, detail)
      return detail
    },
    async loadSession(nativeSessionId) {
      const s = sessions.get(nativeSessionId)
      if (!s) throw new Error(`Missing session ${nativeSessionId}`)
      return s
    },
    async sendPrompt(nativeSessionId, input) {
      const s = sessions.get(nativeSessionId)
      receivedPrompts.push({ nativeSessionId, text: input.text, model: input.model })
      const turnId = `turn-${Date.now()}-${receivedPrompts.length}`
      const hasRef = String(input.text || '').includes('KV cache')
      const reply = [
        '<optimized_prompt>',
        `Refined by ${id}${hasRef ? ' (with ChatGPT KV cache context)' : ''}: Execute structured benchmark with latency/throughput breakdown and reproducible configs.`,
        '</optimized_prompt>',
        '<rationale>',
        `Clarified deliverables, constraints, and evaluation metrics using ${id}.`,
        '</rationale>',
      ].join('\n')

      const turn = {
        id: turnId,
        status: 'completed',
        items: [
          { id: `${turnId}-u`, type: 'user_message', text: input.text },
          { id: `${turnId}-a`, type: 'assistant_message', text: reply },
        ],
      }
      s.turns.push(turn)

      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.started',
        turnId,
        initialItems: [turn.items[0]],
      })
      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'item.delta',
        turnId,
        itemId: turn.items[1].id,
        itemType: 'assistant_message',
        field: 'text',
        delta: reply,
      })
      hostApi?.emitSessionEvent('local', nativeSessionId, {
        type: 'turn.completed',
        turnId,
        status: 'completed',
      })
      return { turnId }
    },
    async interrupt() {},
    async respondApproval() {},
  }
}

async function setupCompanionHarness() {
  const dataDir = await mkdtemp(join(tmpdir(), 'uaw-bridge-mcp-test-'))
  const hub = new AgentHub({ defaultCwd: WORKSPACE_DIR, dataDir, autoWarmup: false })
  await hub.init()

  const chatgptProvider = new ChatGptWebProvider({ dataDir })
  const codexMock = createMockConsultProvider('codex', { name: 'Codex CLI' })
  const agyMock = createMockConsultProvider('antigravity', { name: 'Antigravity' })

  hub.registerProvider(codexMock)
  hub.registerProvider(agyMock)
  hub.registerProvider(chatgptProvider)

  const companion = new CompanionServer({ hub, port: 0 })
  hub.attachCompanionServer(companion)
  const info = await companion.start()

  return {
    dataDir,
    hub,
    companion,
    info,
    codexMock,
    agyMock,
    chatgptProvider,
    async cleanup() {
      await companion.stop()
      await hub.dispose()
      await rm(dataDir, { recursive: true, force: true })
    },
  }
}

/**
 * Lightweight MCP stdio client supporting both newline-delimited JSON-RPC 2.0
 * and Content-Length framed JSON-RPC 2.0.
 */
function createStdioMcpClient(child, framing = 'newline') {
  let stdoutBuf = Buffer.alloc(0)
  const stderrChunks = []
  const pending = new Map()
  const unexpectedMessages = []
  const parseErrors = []

  child.stderr.on('data', (chunk) => {
    stderrChunks.push(chunk.toString('utf8'))
  })

  function handleParsed(msg) {
    if (msg && msg.id !== undefined && pending.has(msg.id)) {
      const waiter = pending.get(msg.id)
      pending.delete(msg.id)
      clearTimeout(waiter.timer)
      waiter.resolve(msg)
    } else {
      unexpectedMessages.push(msg)
    }
  }

  child.stdout.on('data', (chunk) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk])
    if (framing === 'content-length') {
      while (stdoutBuf.length > 0) {
        const sepIdx = stdoutBuf.indexOf('\r\n\r\n')
        if (sepIdx === -1) break
        const header = stdoutBuf.subarray(0, sepIdx).toString('ascii')
        const m = header.match(/content-length\s*:\s*(\d+)/i)
        if (!m) {
          parseErrors.push(`Missing Content-Length header: ${header}`)
          stdoutBuf = stdoutBuf.subarray(sepIdx + 4)
          continue
        }
        const len = Number.parseInt(m[1], 10)
        const total = sepIdx + 4 + len
        if (stdoutBuf.length < total) break
        const body = stdoutBuf.subarray(sepIdx + 4, total).toString('utf8')
        stdoutBuf = stdoutBuf.subarray(total)
        try {
          handleParsed(JSON.parse(body))
        } catch (err) {
          parseErrors.push(`Invalid JSON body: ${body} (${err.message})`)
        }
      }
      return
    }

    while (true) {
      const nl = stdoutBuf.indexOf(0x0a)
      if (nl === -1) break
      const line = stdoutBuf.subarray(0, nl).toString('utf8').trim()
      stdoutBuf = stdoutBuf.subarray(nl + 1)
      if (!line) continue
      try {
        handleParsed(JSON.parse(line))
      } catch (err) {
        parseErrors.push(`Non-JSON line on stdout: ${line} (${err.message})`)
      }
    }
  })

  function writeRaw(payload) {
    const json = JSON.stringify(payload)
    if (framing === 'content-length') {
      const len = Buffer.byteLength(json, 'utf8')
      child.stdin.write(`Content-Length: ${len}\r\n\r\n${json}`)
    } else {
      child.stdin.write(`${json}\n`)
    }
  }

  return {
    request(id, method, params = undefined, timeoutMs = 10_000) {
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectPromise(new Error(`Timeout waiting for MCP response id=${id} (${method}). stderr=${stderrChunks.join('')}`))
        }, timeoutMs)
        pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer })
        const msg = { jsonrpc: '2.0', id, method }
        if (params !== undefined) msg.params = params
        writeRaw(msg)
      })
    },
    notify(method, params = undefined) {
      const msg = { jsonrpc: '2.0', method }
      if (params !== undefined) msg.params = params
      writeRaw(msg)
    },
    getParseErrors() {
      return parseErrors
    },
    getUnexpectedMessages() {
      return unexpectedMessages
    },
    getStderr() {
      return stderrChunks.join('')
    },
    async close() {
      for (const [, waiter] of pending) clearTimeout(waiter.timer)
      pending.clear()
      try {
        child.stdin.end()
      } catch {}
      await new Promise((resolveClose) => {
        if (child.exitCode !== null || child.killed) {
          resolveClose()
          return
        }
        const killTimer = setTimeout(() => {
          try { child.kill('SIGTERM') } catch {}
        }, 1500)
        child.once('exit', () => {
          clearTimeout(killTimer)
          resolveClose()
        })
      })
    },
  }
}

test('CompanionServer auth, CORS, ChatGPT sync/list/search/session, agents, and consult recursion guard', async () => {
  const ctx = await setupCompanionHarness()
  try {
    const { url, token, runtimeFile } = ctx.info
    assert.ok(url.startsWith('http://127.0.0.1:'), `Expected loopback URL, got ${url}`)
    assert.ok(token.length >= 32, 'Expected high-entropy bearer token')
    assert.equal(existsSync(runtimeFile), true, 'Expected companion-runtime.json to exist')

    const runtimeJson = JSON.parse(await readFile(runtimeFile, 'utf8'))
    assert.equal(runtimeJson.url, url)
    assert.equal(runtimeJson.token, token)
    assert.equal(runtimeJson.pid, process.pid)

    // 1. Auth rejection: missing & wrong Bearer token -> 401
    const noAuthRes = await fetch(`${url}/companion/health`)
    assert.equal(noAuthRes.status, 401)

    const badAuthRes = await fetch(`${url}/companion/health`, {
      headers: { Authorization: 'Bearer wrong-token-12345' },
    })
    assert.equal(badAuthRes.status, 401)

    // 2. CORS preflight: allow chrome-extension://* and reject arbitrary web origins
    const corsOk = await fetch(`${url}/companion/chatgpt/sync`, {
      method: 'OPTIONS',
      headers: { Origin: 'chrome-extension://uawtestextensionid123456' },
    })
    assert.equal(corsOk.status, 204)
    assert.equal(
      corsOk.headers.get('access-control-allow-origin'),
      'chrome-extension://uawtestextensionid123456',
    )
    assert.match(corsOk.headers.get('access-control-allow-headers') || '', /Authorization/i)

    const corsUntrusted = await fetch(`${url}/companion/chatgpt/sync`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' },
    })
    assert.equal(corsUntrusted.status, 204)
    assert.equal(corsUntrusted.headers.get('access-control-allow-origin'), null)

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    }

    // 3. Health check with valid Bearer token
    const healthRes = await fetch(`${url}/companion/health`, { headers: authHeaders })
    assert.equal(healthRes.status, 200)
    const healthData = await healthRes.json()
    assert.equal(healthData.ok, true)
    assert.equal(healthData.chatgptSyncedCount, 0)

    // 4. Sync ChatGPT Web conversation
    const syncPayload = {
      conversationId: 'conv-kv-001',
      title: 'PagedAttention KV Cache 架构讨论',
      url: 'https://chatgpt.com/c/conv-kv-001',
      model: 'gpt-4o',
      messages: [
        { role: 'user', content: '请帮我设计一个 KV cache 分页压缩的基准测试方案。' },
        {
          role: 'assistant',
          content:
            '建议比较 PagedAttention 与量化 KV cache 在吞吐量和 TTFT 上的差异：\n\n```python\ndef bench_kv(seq_len=8192):\n    return seq_len * 2\n```\n\n公式：$$\\text{Memory} = 2 L H d_h$$',
        },
      ],
    }
    const syncRes = await fetch(`${url}/companion/chatgpt/sync`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(syncPayload),
    })
    assert.equal(syncRes.status, 200)
    const syncBody = await syncRes.json()
    assert.equal(syncBody.ok, true)
    assert.equal(syncBody.count, 1)
    assert.equal(syncBody.synced[0].sessionKey, 'chatgpt-web:local:conv-kv-001')

    // 5. List / Search / Read ChatGPT sessions
    const listRes = await fetch(`${url}/companion/chatgpt/list`, { headers: authHeaders })
    assert.equal(listRes.status, 200)
    const listBody = await listRes.json()
    assert.equal(listBody.sessions.length, 1)
    assert.equal(listBody.sessions[0].title, 'PagedAttention KV Cache 架构讨论')

    const searchHitRes = await fetch(`${url}/companion/chatgpt/search?q=PagedAttention&limit=5`, {
      headers: authHeaders,
    })
    assert.equal(searchHitRes.status, 200)
    const searchHit = await searchHitRes.json()
    assert.equal(searchHit.sessions.length, 1)

    const searchMissRes = await fetch(`${url}/companion/chatgpt/search?q=nonexistent_topic_xyz&limit=5`, {
      headers: authHeaders,
    })
    const searchMiss = await searchMissRes.json()
    assert.equal(searchMiss.sessions.length, 0)

    const sessionRes = await fetch(`${url}/companion/chatgpt/session?id=conv-kv-001&maxChars=8000`, {
      headers: authHeaders,
    })
    assert.equal(sessionRes.status, 200)
    const sessionBody = await sessionRes.json()
    assert.equal(sessionBody.session.conversationId, 'conv-kv-001')
    assert.equal(sessionBody.session.readOnly, false)
    assert.match(sessionBody.session.markdown, /def bench_kv/)
    assert.match(sessionBody.session.markdown, /\\text\{Memory\}/)

    const missingRes = await fetch(`${url}/companion/chatgpt/session?id=missing-conv`, {
      headers: authHeaders,
    })
    assert.equal(missingRes.status, 404)

    // 6. GET /companion/agents
    const agentsRes = await fetch(`${url}/companion/agents`, { headers: authHeaders })
    assert.equal(agentsRes.status, 200)
    const agentsBody = await agentsRes.json()
    const providerIds = agentsBody.providers.map((p) => p.id)
    assert.ok(providerIds.includes('codex'))
    assert.ok(providerIds.includes('antigravity'))
    assert.ok(providerIds.includes('chatgpt-web'))
    const cg = agentsBody.providers.find((p) => p.id === 'chatgpt-web')
    assert.equal(cg.readOnly, false)
    assert.equal(cg.capabilities.bidirectionalWebBridge, true)

    // 7. POST /companion/consult (1-hop depth=1 succeeds & passes reference context)
    const consultRes = await fetch(`${url}/companion/consult`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        targetProviderId: 'antigravity',
        prompt: '帮我优化这个 KV cache benchmark prompt',
        purpose: 'optimize_prompt',
        referenceSessionKeys: ['chatgpt-web:local:conv-kv-001'],
        depth: 1,
      }),
    })
    assert.equal(consultRes.status, 200)
    const consultBody = await consultRes.json()
    assert.equal(consultBody.ok, true)
    assert.equal(consultBody.record.targetProviderId, 'antigravity')
    assert.match(consultBody.record.optimizedPrompt, /Refined by antigravity \(with ChatGPT KV cache context\)/)
    assert.match(consultBody.record.rationale, /Clarified deliverables/)

    // 8. Recursion guard: depth > 1 rejected with HTTP 400
    const recurseRes = await fetch(`${url}/companion/consult`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        targetProviderId: 'codex',
        prompt: 'nested recursive call',
        depth: 2,
      }),
    })
    assert.equal(recurseRes.status, 400)
    const recurseBody = await recurseRes.json()
    assert.match(recurseBody.error, /recursion depth/i)

    // 9. Consulting chatgpt-web fails fast with HTTP 400 when Chrome bidirectional bridge is disconnected
    const offlineConsultRes = await fetch(`${url}/companion/consult`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        targetProviderId: 'chatgpt-web',
        prompt: 'requires active chrome bridge',
        depth: 1,
      }),
    })
    assert.equal(offlineConsultRes.status, 400)
  } finally {
    await ctx.cleanup()
  }
})

test('Cross-Agent MCP stdio server (newline-delimited JSON-RPC 2.0 via companion-runtime.json discovery)', async () => {
  const ctx = await setupCompanionHarness()
  const child = spawn(process.execPath, [MCP_SCRIPT], {
    env: {
      ...process.env,
      UAW_BRIDGE_URL: '',
      UAW_BRIDGE_TOKEN: '',
      UAW_RUNTIME_FILE: ctx.info.runtimeFile,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const client = createStdioMcpClient(child, 'newline')

  try {
    // Seed a synced ChatGPT conversation first
    await ctx.hub.syncChatGptConversations({
      conversationId: 'conv-mcp-42',
      title: 'FlashAttention-3 Prompt Plan',
      url: 'https://chatgpt.com/c/conv-mcp-42',
      model: 'gpt-5',
      messages: [
        { role: 'user', content: 'Draft a KV cache & FlashAttention-3 ablation plan.' },
        {
          role: 'assistant',
          content: 'Step 1: Measure baseline latency.\nStep 2: Profile warp specialization.',
        },
      ],
    })

    // 1. initialize
    const initRes = await client.request(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'uaw-test-client', version: '0.1.0' },
    })
    assert.equal(initRes.jsonrpc, '2.0')
    assert.equal(initRes.id, 1)
    assert.equal(initRes.result.protocolVersion, '2025-03-26')
    assert.equal(initRes.result.serverInfo.name, 'uaw-cross-agent-bridge')
    assert.ok(initRes.result.capabilities.tools)

    // 2. notifications/initialized (must not produce a response)
    client.notify('notifications/initialized')

    // 3. ping
    const pingRes = await client.request(2, 'ping')
    assert.deepEqual(pingRes.result, {})

    // 4. tools/list -> all 7 tools (4 cross-agent + 3 native workspace bridge)
    const listRes = await client.request(3, 'tools/list')
    const toolNames = listRes.result.tools.map((t) => t.name)
    assert.deepEqual(toolNames, [
      'uaw_list_agents',
      'uaw_consult_agent',
      'uaw_search_chatgpt_sessions',
      'uaw_read_chatgpt_session',
      'uaw_workspace_list',
      'uaw_workspace_context',
      'uaw_workspace_action',
    ])

    // 5. tools/call -> uaw_list_agents
    const agentsCall = await client.request(4, 'tools/call', {
      name: 'uaw_list_agents',
      arguments: {},
    })
    assert.equal(agentsCall.result.isError, undefined)
    const agentsText = agentsCall.result.content[0].text
    assert.match(agentsText, /codex/)
    assert.match(agentsText, /antigravity/)
    assert.match(agentsText, /chatgpt-web/)

    // 6. tools/call -> uaw_search_chatgpt_sessions
    const searchCall = await client.request(5, 'tools/call', {
      name: 'uaw_search_chatgpt_sessions',
      arguments: { query: 'FlashAttention', limit: 5 },
    })
    assert.equal(searchCall.result.isError, undefined)
    const searchText = searchCall.result.content[0].text
    assert.match(searchText, /FlashAttention-3 Prompt Plan/)
    assert.match(searchText, /conv-mcp-42/)

    // 7. tools/call -> uaw_read_chatgpt_session
    const readCall = await client.request(6, 'tools/call', {
      name: 'uaw_read_chatgpt_session',
      arguments: { session_id: 'conv-mcp-42', max_chars: 12000 },
    })
    assert.equal(readCall.result.isError, undefined)
    const readText = readCall.result.content[0].text
    assert.match(readText, /FlashAttention-3 Prompt Plan/)
    assert.match(readText, /Profile warp specialization/)

    // 8. tools/call -> uaw_consult_agent (with reference_chatgpt_ids)
    const consultCall = await client.request(7, 'tools/call', {
      name: 'uaw_consult_agent',
      arguments: {
        target_provider: 'antigravity',
        prompt: 'Turn this into an executable benchmark prompt for Codex CLI',
        purpose: 'optimize_prompt',
        reference_chatgpt_ids: ['conv-mcp-42'],
      },
    })
    assert.equal(consultCall.result.isError, undefined)
    const consultText = consultCall.result.content[0].text
    assert.match(consultText, /## Optimized Prompt/)
    assert.match(consultText, /Refined by antigravity \(with ChatGPT KV cache context\)/)
    assert.match(consultText, /## Rationale/)

    // Verify zero non-JSON pollution on stdout and zero unsolicited notification replies
    assert.deepEqual(client.getParseErrors(), [])
    assert.deepEqual(client.getUnexpectedMessages(), [])
  } finally {
    await client.close()
    await ctx.cleanup()
  }
})

test('Cross-Agent MCP stdio server supports Content-Length framing and env URL/Token discovery', async () => {
  const ctx = await setupCompanionHarness()
  const child = spawn(process.execPath, [MCP_SCRIPT], {
    env: {
      ...process.env,
      UAW_BRIDGE_URL: ctx.info.url,
      UAW_BRIDGE_TOKEN: ctx.info.token,
      UAW_RUNTIME_FILE: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const client = createStdioMcpClient(child, 'content-length')

  try {
    const initRes = await client.request(10, 'initialize', { protocolVersion: '2024-11-05' })
    assert.equal(initRes.result.protocolVersion, '2024-11-05')

    const agentsRes = await client.request(11, 'tools/call', {
      name: 'uaw_list_agents',
      arguments: {},
    })
    assert.match(agentsRes.result.content[0].text, /chatgpt-web/)
    assert.deepEqual(client.getParseErrors(), [])
  } finally {
    await client.close()
    await ctx.cleanup()
  }
})

test('ChatGPT Companion Extension manifest.json MV3 validity & strict zero-cookie read-only safety', async () => {
  const manifestPath = join(EXT_DIR, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))

  assert.equal(manifest.manifest_version, 3)
  assert.equal(manifest.version, '0.5.0')
  assert.equal(manifest.name, 'Siling · 全网页伴随与 ChatGPT 桥接')
  assert.ok(Array.isArray(manifest.permissions))
  assert.ok(manifest.permissions.includes('storage'))
  assert.ok(manifest.permissions.includes('activeTab'))
  assert.ok(manifest.permissions.includes('scripting'))
  assert.ok(manifest.permissions.includes('tabs'))
  assert.ok(manifest.permissions.includes('alarms'))
  assert.ok(manifest.permissions.includes('contextMenus'))

  // NON-NEGOTIABLE safety checks
  assert.equal(manifest.permissions.includes('cookies'), false, 'Extension MUST NOT request cookies permission')
  assert.equal(manifest.permissions.includes('webRequest'), false)
  assert.equal(manifest.permissions.includes('debugger'), false)

  assert.ok(Array.isArray(manifest.host_permissions))
  assert.ok(manifest.host_permissions.includes('http://127.0.0.1/*'))
  assert.ok(manifest.host_permissions.includes('https://chatgpt.com/*'))
  assert.ok(manifest.host_permissions.includes('https://chat.openai.com/*'))

  assert.equal(manifest.background?.service_worker, 'background.js')
  assert.equal(manifest.action?.default_popup, 'popup.html')
  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length >= 1)
  assert.ok(manifest.content_scripts[0].matches.includes('https://chatgpt.com/*'))
  assert.ok(manifest.content_scripts[0].matches.includes('https://chat.openai.com/*'))
  assert.ok(manifest.content_scripts[0].js.includes('content.js'))

  // Verify all referenced files exist and contain zero forbidden cookie / backend-api access
  const jsFiles = ['background.js', 'content.js', 'popup.js', 'web-extractor.js', 'web-radar.js']
  for (const rel of [...jsFiles, 'popup.html', 'popup.css', 'README.md']) {
    assert.equal(existsSync(join(EXT_DIR, rel)), true, `Missing extension file: ${rel}`)
  }

  for (const rel of jsFiles) {
    const raw = await readFile(join(EXT_DIR, rel), 'utf8')
    const codeOnly = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|\s)\/\/.*$/gm, '')
    assert.equal(/chrome\.cookies/i.test(codeOnly), false, `${rel} must never touch chrome.cookies`)
    assert.equal(/document\.cookie/i.test(codeOnly), false, `${rel} must never touch document.cookie`)
    assert.equal(/\/backend-api\//i.test(codeOnly), false, `${rel} must never call ChatGPT backend-api`)
  }
})

// Minimal DOM tree helper for unit-testing content.js HTML-to-Markdown extraction without external deps
function createMockDom() {
  class MockNode {
    constructor(nodeType) {
      this.nodeType = nodeType
      this.childNodes = []
      this.parentNode = null
    }
    get textContent() {
      if (this.nodeType === 3) return this.nodeValue
      return this.childNodes.map((c) => c.textContent).join('')
    }
  }

  class MockText extends MockNode {
    constructor(value) {
      super(3)
      this.nodeValue = String(value)
    }
  }

  class MockElement extends MockNode {
    constructor(tagName, attrs = {}, children = []) {
      super(1)
      this.tagName = tagName.toUpperCase()
      this.attrs = { ...attrs }
      this.className = attrs.class || ''
      for (const ch of children) {
        const node = typeof ch === 'string' ? new MockText(ch) : ch
        node.parentNode = this
        this.childNodes.push(node)
      }
    }
    getAttribute(name) {
      if (name === 'class') return this.className || this.attrs.class || null
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? String(this.attrs[name]) : null
    }
    contains(other) {
      if (this === other) return true
      let cur = other
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
    matchesSimple(sel) {
      const s = sel.trim()
      if (!s) return false
      if (s === '*') return true
      if (s.startsWith('.')) {
        const classes = this.className.split(/\s+/).filter(Boolean)
        const required = s.slice(1).split('.').filter(Boolean)
        return required.every((c) => classes.includes(c))
      }
      const attrContains = s.match(/^([a-z0-9]*)?\[([^=\]^*]+)\*="([^"]*)"\]$/i)
      if (attrContains) {
        const [, tag, attr, sub] = attrContains
        if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false
        const actual = this.getAttribute(attr)
        return actual !== null && actual.includes(sub)
      }
      const attrPrefix = s.match(/^([a-z0-9]*)?\[([^=\]^*]+)\^="([^"]*)"\]$/i)
      if (attrPrefix) {
        const [, tag, attr, prefix] = attrPrefix
        if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false
        const actual = this.getAttribute(attr)
        return actual !== null && actual.startsWith(prefix)
      }
      const attrEq = s.match(/^([a-z0-9]*)?\[([^=\]^*]+)(?:="([^"]*)")?\]$/i)
      if (attrEq) {
        const [, tag, attr, val] = attrEq
        if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false
        const actual = this.getAttribute(attr)
        if (actual === null) return false
        if (val !== undefined) return actual === val
        return true
      }
      return this.tagName.toLowerCase() === s.toLowerCase()
    }
    matches(selector) {
      return selector.split(',').some((part) => {
        const tokens = part.trim().split(/\s+/)
        if (tokens.length === 1) return this.matchesSimple(tokens[0])
        // Simple descendant selector support (e.g. `main article`)
        if (!this.matchesSimple(tokens[tokens.length - 1])) return false
        let ancestor = this.parentNode
        for (let i = tokens.length - 2; i >= 0; i -= 1) {
          while (ancestor && !(ancestor instanceof MockElement && ancestor.matchesSimple(tokens[i]))) {
            ancestor = ancestor.parentNode
          }
          if (!ancestor) return false
          ancestor = ancestor.parentNode
        }
        return true
      })
    }
    querySelectorAll(selector) {
      const results = []
      const walk = (node) => {
        for (const ch of node.childNodes) {
          if (ch instanceof MockElement) {
            if (ch.matches(selector)) results.push(ch)
            walk(ch)
          }
        }
      }
      walk(this)
      return results
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null
    }
  }

  const h = (tag, attrs = {}, children = []) => new MockElement(tag, attrs, children)
  return { h, MockElement, MockText }
}

test('ChatGPT Companion Extension DOM extraction & Markdown conversion (code, lists, tables, KaTeX, fallback)', async () => {
  const contentSrc = await readFile(join(EXT_DIR, 'content.js'), 'utf8')
  const sandbox = { URL }
  vm.createContext(sandbox)
  vm.runInContext(contentSrc, sandbox)
  const extractor = sandbox.__UAW_CHATGPT_EXTRACTOR__
  assert.ok(extractor, 'Expected __UAW_CHATGPT_EXTRACTOR__ helpers to load')

  // 1. URL conversation ID parsing
  assert.equal(
    extractor.parseConversationIdFromUrl('https://chatgpt.com/c/67a1b2c3-def0-4567-89ab-cdef01234567'),
    '67a1b2c3-def0-4567-89ab-cdef01234567',
  )
  assert.equal(
    extractor.parseConversationIdFromUrl('https://chatgpt.com/g/g-abc123-research/c/conv_9988'),
    'conv_9988',
  )
  const fallbackA = extractor.parseConversationIdFromUrl('https://chatgpt.com/', 'Untitled Chat')
  const fallbackB = extractor.parseConversationIdFromUrl('https://chatgpt.com/', 'Untitled Chat')
  assert.equal(fallbackA, fallbackB)
  assert.match(fallbackA, /^web-[0-9a-f]{16}$/)

  // 2. Title cleaning
  assert.equal(extractor.cleanDocumentTitle('CUDA Kernel Tuning | ChatGPT'), 'CUDA Kernel Tuning')
  assert.equal(extractor.cleanDocumentTitle('ChatGPT', 'First line of prompt\nSecond line'), 'First line of prompt')

  // 3. Rich DOM extraction with [data-message-author-role]
  const { h } = createMockDom()
  const rootEl = h('body', {}, [
    h('header', {}, [
      h('button', { 'data-testid': 'model-switcher-dropdown-button' }, ['ChatGPT 5']),
    ]),
    h('main', {}, [
      h('div', { 'data-message-author-role': 'user', 'data-message-id': 'u-1' }, [
        h('div', { class: 'whitespace-pre-wrap' }, ['解释 FlashAttention 并给出公式和代码。']),
      ]),
      h(
        'div',
        {
          'data-message-author-role': 'assistant',
          'data-message-id': 'a-1',
          'data-message-model-slug': 'gpt-5-thinking',
        },
        [
          h('div', { class: 'markdown' }, [
            h('h2', {}, ['核心原理']),
            h('p', {}, [
              '使用 ',
              h('code', {}, ['SRAM']),
              ' 分块计算，详见 ',
              h('a', { href: 'https://arxiv.org/abs/2205.14135' }, ['FlashAttention Paper']),
              '，行内复杂度为 ',
              h('span', { class: 'katex' }, [
                h('span', { class: 'katex-mathml' }, [
                  h('math', {}, [
                    h('semantics', {}, [
                      h('annotation', { encoding: 'application/x-tex' }, ['O(N)']),
                    ]),
                  ]),
                ]),
                h('span', { class: 'katex-html', 'aria-hidden': 'true' }, ['O(N) visual duplicate']),
              ]),
              '。',
            ]),
            h('span', { class: 'katex-display' }, [
              h('span', { class: 'katex' }, [
                h('span', { class: 'katex-mathml' }, [
                  h('annotation', { encoding: 'application/x-tex' }, ['\\text{Attn}(Q,K,V)=\\text{softmax}(QK^T)V']),
                ]),
                h('span', { class: 'katex-html', 'aria-hidden': 'true' }, ['visual duplicate']),
              ]),
            ]),
            h('blockquote', {}, [h('p', {}, ['IO-awareness is key.'])]),
            h('ul', {}, [
              h('li', {}, ['Tiling in SRAM']),
              h('li', {}, ['Recomputation in backward pass']),
            ]),
            h('table', {}, [
              h('thead', {}, [
                h('tr', {}, [h('th', {}, ['Method']), h('th', {}, ['HBM IO'])]),
              ]),
              h('tbody', {}, [
                h('tr', {}, [h('td', {}, ['Standard']), h('td', {}, ['O(N^2)'])]),
                h('tr', {}, [h('td', {}, ['FlashAttention']), h('td', {}, ['O(N^2 d^2 / M)'])]),
              ]),
            ]),
            h('pre', {}, [
              h('div', {}, [
                h('span', {}, ['python']),
                h('button', {}, ['Copy code']),
              ]),
              h('code', { class: 'language-python' }, ['def flash_attn(q, k, v):\n    return q @ k.T @ v\n']),
            ]),
          ]),
        ],
      ),
    ]),
  ])

  const doc = {
    title: 'FlashAttention 深度解析 - ChatGPT',
    URL: 'https://chatgpt.com/c/fa-12345',
    querySelector: (s) => rootEl.querySelector(s),
    querySelectorAll: (s) => rootEl.querySelectorAll(s),
  }

  const conv = extractor.extractConversationFromDocument(doc, { href: 'https://chatgpt.com/c/fa-12345' })
  assert.equal(conv.conversationId, 'fa-12345')
  assert.equal(conv.title, 'FlashAttention 深度解析')
  assert.equal(conv.model, 'gpt-5-thinking')
  assert.equal(conv.messages.length, 2)
  assert.equal(conv.messages[0].role, 'user')
  assert.equal(conv.messages[0].content, '解释 FlashAttention 并给出公式和代码。')

  const md = conv.messages[1].content
  assert.match(md, /^## 核心原理/m)
  assert.match(md, /`SRAM`/)
  assert.match(md, /\[FlashAttention Paper\]\(https:\/\/arxiv\.org\/abs\/2205\.14135\)/)
  assert.match(md, /\$O\(N\)\$/)
  assert.equal(md.includes('visual duplicate'), false, 'Must not emit duplicate .katex-html visual text')
  assert.match(md, /\$\$\n\\text\{Attn\}\(Q,K,V\)=\\text\{softmax\}\(QK\^T\)V\n\$\$/)
  assert.match(md, /> IO-awareness is key\./)
  assert.match(md, /- Tiling in SRAM\n- Recomputation in backward pass/)
  assert.match(md, /\| Method \| HBM IO \|\n\| --- \| --- \|\n\| Standard \| O\(N\^2\) \|/)
  assert.match(md, /```python\ndef flash_attn\(q, k, v\):\n    return q @ k\.T @ v\n```/)
  assert.equal(md.includes('Copy code'), false, 'Must strip Copy code button chrome')

  // 4. Fallback <article> extraction when [data-message-author-role] is absent
  const fallbackRoot = h('main', {}, [
    h('article', { 'data-testid': 'conversation-turn-1' }, [
      h('h5', { class: 'sr-only' }, ['You said:']),
      h('p', {}, ['Summarize RLHF in one sentence.']),
    ]),
    h('article', { 'data-testid': 'conversation-turn-2' }, [
      h('h6', { class: 'sr-only' }, ['ChatGPT said:']),
      h('p', {}, ['RLHF aligns models with human preferences via reward modeling and policy optimization.']),
    ]),
  ])
  const fallbackDoc = {
    title: 'ChatGPT',
    URL: 'https://chatgpt.com/c/fallback-99',
    querySelector: (s) => fallbackRoot.querySelector(s),
    querySelectorAll: (s) => fallbackRoot.querySelectorAll(s),
  }
  const fallbackConv = extractor.extractConversationFromDocument(fallbackDoc, {
    href: 'https://chatgpt.com/c/fallback-99',
  })
  assert.equal(fallbackConv.conversationId, 'fallback-99')
  assert.equal(fallbackConv.title, 'Summarize RLHF in one sentence.')
  assert.equal(fallbackConv.messages.length, 2)
  assert.equal(fallbackConv.messages[0].role, 'user')
  assert.equal(fallbackConv.messages[1].role, 'assistant')
  assert.match(fallbackConv.messages[1].content, /RLHF aligns models/)
})

test('ChatGPT Companion Extension v0.3.1 cascading strategies (2026 section turns, decoy .markdown, action wrappers, Chinese <main> fallback)', async () => {
  const contentSrc = await readFile(join(EXT_DIR, 'content.js'), 'utf8')
  const sandbox = { URL }
  vm.createContext(sandbox)
  vm.runInContext(contentSrc, sandbox)
  const extractor = sandbox.__UAW_CHATGPT_EXTRACTOR__
  assert.equal(extractor.version, '0.5.0')

  const { h } = createMockDom()
  const makeDoc = (rootEl, title, url) => ({
    title,
    URL: url,
    body: rootEl,
    querySelector: (s) => rootEl.querySelector(s),
    querySelectorAll: (s) => rootEl.querySelectorAll(s),
  })

  // Case A: Modern 2026 <section data-testid="conversation-turn-*" data-turn="..."> WITHOUT [data-message-author-role],
  //         plus an empty decoy [data-message-author-role] so Strategy 1 MUST cascade into Strategy 2!
  const modernRoot = h('body', {}, [
    h('main', {}, [
      // Empty role node that previously broke extraction by short-circuiting `else`
      h('div', { 'data-message-author-role': 'assistant' }, [h('div', { class: 'markdown' }, [])]),
      h('section', { 'data-testid': 'conversation-turn-1', 'data-turn': 'user' }, [
        h('h5', { class: 'sr-only' }, ['你说：']),
        h('div', { class: 'user-message-bubble-color' }, [
          h('div', { class: 'whitespace-pre-wrap' }, ['帮我优化统一 Agent 工作台提示词']),
        ]),
      ]),
      h('section', { 'data-testid': 'conversation-turn-2', 'data-turn': 'assistant' }, [
        h('h6', { class: 'sr-only' }, ['ChatGPT 说：']),
        // Empty decoy .markdown before real .markdown + multiple .markdown chunks
        h('div', { class: 'markdown prose' }, []),
        h('div', { class: 'markdown prose' }, [
          h('p', {}, ['第一部分：先明确目标、约束和验收标准。']),
        ]),
        // Wrapper with "action" in data-testid wrapping real .markdown MUST NOT be skipped!
        h('div', { 'data-testid': 'turn-actions-wrapper' }, [
          h('div', { class: 'markdown prose' }, [
            h('p', {}, ['第二部分：给出 2026 代码块示例：']),
            h('div', { 'data-markdown-copy': 'code-block', 'data-language': 'ts' }, [
              h('div', { 'data-markdown-copy': 'exclude' }, ['ts', h('button', {}, ['复制代码'])]),
              h('code', { class: 'language-ts' }, ['export const ok = true\n']),
            ]),
          ]),
          // Pure leaf action bar without prose MUST be skipped
          h('div', { 'data-testid': 'copy-turn-action-button' }, [
            h('button', {}, ['复制']),
            h('span', {}, ['Good response']),
          ]),
        ]),
      ]),
      // Composer form inside <main> MUST be ignored
      h('form', {}, [
        h('div', { id: 'prompt-textarea', contenteditable: 'true', class: 'ProseMirror' }, [
          h('p', {}, ['草稿内容不应被提取']),
        ]),
      ]),
    ]),
  ])

  const modernRes = extractor.extractConversationWithDiagnostics(
    makeDoc(modernRoot, '优化统一 Agent 工作台提示词 | ChatGPT', 'https://chatgpt.com/c/2026-section-test'),
    { href: 'https://chatgpt.com/c/2026-section-test' },
  )
  assert.equal(modernRes.diagnostics.strategy, 'conversation-turn')
  assert.equal(modernRes.conversation.conversationId, '2026-section-test')
  assert.equal(modernRes.conversation.title, '优化统一 Agent 工作台提示词')
  assert.equal(modernRes.conversation.messages.length, 2)
  assert.equal(modernRes.conversation.messages[0].role, 'user')
  assert.equal(modernRes.conversation.messages[0].content, '帮我优化统一 Agent 工作台提示词')
  assert.equal(modernRes.conversation.messages[1].role, 'assistant')
  assert.match(modernRes.conversation.messages[1].content, /第一部分：先明确目标/)
  assert.match(modernRes.conversation.messages[1].content, /第二部分：给出 2026 代码块示例/)
  assert.match(modernRes.conversation.messages[1].content, /```ts\nexport const ok = true\n```/)
  assert.equal(modernRes.conversation.messages[1].content.includes('Good response'), false)
  assert.equal(modernRes.conversation.messages[1].content.includes('复制代码'), false)
  assert.equal(
    modernRes.conversation.messages.some((m) => m.content.includes('草稿内容')),
    false,
    'Must never extract composer draft from form/ProseMirror',
  )

  // Case B: Strategy 5 (<main> structural fallback) — NO data-message-author-role, NO conversation-turn,
  //         NO section/article; only .user-message-bubble-color + .markdown.prose + Chinese sr-only
  const mainFallbackRoot = h('body', {}, [
    h('nav', {}, [h('div', { class: 'whitespace-pre-wrap' }, ['侧边栏历史标题不应提取'])]),
    h('main', {}, [
      h('div', { class: 'thread-item' }, [
        h('span', { class: 'sr-only' }, ['你说：']),
        h('div', { class: 'user-message-bubble-color' }, [
          h('div', { class: 'whitespace-pre-wrap' }, ['请总结统一 Agent 工作台的核心亮点']),
        ]),
      ]),
      h('div', { class: 'thread-item' }, [
        h('span', { class: 'sr-only' }, ['ChatGPT 说：']),
        h('div', { class: 'markdown prose' }, [
          h('p', {}, ['核心亮点包括：']),
          h('div', { class: 'whitespace-pre-wrap' }, ['1. 跨 Agent 咨询']),
          h('p', {}, ['2. 只读 ChatGPT 网页伴随同步']),
        ]),
      ]),
      h('form', {}, [
        h('div', { id: 'prompt-textarea', contenteditable: 'true', class: 'whitespace-pre-wrap' }, [
          '未发送的输入框内容',
        ]),
      ]),
    ]),
  ])

  const fallbackRes = extractor.extractConversationWithDiagnostics(
    makeDoc(mainFallbackRoot, '优化统一 Agent 工作台提示词', 'https://chatgpt.com/c/main-fallback-cn'),
    { href: 'https://chatgpt.com/c/main-fallback-cn' },
  )
  assert.equal(fallbackRes.diagnostics.strategy, 'main-content-blocks')
  assert.equal(fallbackRes.conversation.messages.length, 2)
  assert.equal(fallbackRes.conversation.messages[0].role, 'user')
  assert.equal(fallbackRes.conversation.messages[0].content, '请总结统一 Agent 工作台的核心亮点')
  assert.equal(fallbackRes.conversation.messages[1].role, 'assistant')
  assert.match(fallbackRes.conversation.messages[1].content, /核心亮点包括/)
  assert.match(fallbackRes.conversation.messages[1].content, /1\. 跨 Agent 咨询/)
  assert.match(fallbackRes.conversation.messages[1].content, /2\. 只读 ChatGPT 网页伴随同步/)
  assert.equal(
    fallbackRes.conversation.messages.some((m) => m.content.includes('侧边栏历史') || m.content.includes('未发送')),
    false,
  )

  // Case C: Empty page diagnostics contain ONLY numeric counters & strategy (zero sensitive data)
  const emptyRoot = h('body', {}, [h('main', {}, [])])
  const emptyRes = extractor.extractConversationWithDiagnostics(
    makeDoc(emptyRoot, 'ChatGPT', 'https://chatgpt.com/'),
    { href: 'https://chatgpt.com/' },
  )
  assert.equal(emptyRes.conversation.messages.length, 0)
  assert.equal(emptyRes.diagnostics.strategy, 'none')
  assert.equal(emptyRes.diagnostics.turnNodes, 0)
  assert.equal(emptyRes.diagnostics.markdownNodes, 0)
  assert.equal(emptyRes.diagnostics.mainTextLen, 0)
})

test('Cross-Agent MCP runtime discovery prefers live PID (including launch.py harness/uaw layout) and returns clean MCP errors', async () => {
  const fakeWorktree = await mkdtemp(join(tmpdir(), 'uaw-mcp-discovery-'))
  try {
    const dirOldLive = join(fakeWorktree, 'data', 'runtime', 'dsh-worktree-3081', 'uaw')
    const dirNewLiveHarness = join(fakeWorktree, 'data', 'runtime', 'dsh-worktree-3083', 'harness', 'uaw')
    const dirLibraryHarness = join(fakeWorktree, 'data', 'runtime', 'dsh-siling', 'harness', 'uaw')
    const dirDeadNewest = join(fakeWorktree, 'data', 'runtime', 'dsh-worktree-3099', 'harness', 'uaw')
    await mkdir(dirOldLive, { recursive: true })
    await mkdir(dirNewLiveHarness, { recursive: true })
    await mkdir(dirLibraryHarness, { recursive: true })
    await mkdir(dirDeadNewest, { recursive: true })

    await writeFile(
      join(dirOldLive, 'companion-runtime.json'),
      JSON.stringify({
        port: 3181,
        url: 'http://127.0.0.1:3181',
        token: 'tok-old-live',
        pid: process.pid,
        updatedAt: '2026-12-06T01:00:00.000Z',
      }),
    )
    await writeFile(
      join(dirLibraryHarness, 'companion-runtime.json'),
      JSON.stringify({
        port: 3182,
        url: 'http://127.0.0.1:3182',
        token: 'tok-lib-live',
        pid: process.pid,
        updatedAt: '2026-12-06T01:30:00.000Z',
      }),
    )
    await writeFile(
      join(dirNewLiveHarness, 'companion-runtime.json'),
      JSON.stringify({
        port: 3183,
        url: 'http://127.0.0.1:3183',
        token: 'tok-new-live-harness',
        pid: process.pid,
        updatedAt: '2026-12-06T02:00:00.000Z',
      }),
    )
    await writeFile(
      join(dirDeadNewest, 'companion-runtime.json'),
      JSON.stringify({
        port: 3199,
        url: 'http://127.0.0.1:3199',
        token: 'tok-dead-newest',
        pid: 99999999,
        updatedAt: '2026-12-06T09:00:00.000Z',
      }),
    )

    const discovered = await discoverCompanionConnection(
      {},
      { worktreeRoot: fakeWorktree, homeDir: join(fakeWorktree, 'empty-home') },
    )
    assert.equal(discovered.url, 'http://127.0.0.1:3183')
    assert.equal(discovered.token, 'tok-new-live-harness')

    // Also verify dsh-siling/harness/uaw discovery when journal-3083 is absent
    await rm(dirNewLiveHarness, { recursive: true, force: true })
    const discoveredLib = await discoverCompanionConnection(
      {},
      { worktreeRoot: fakeWorktree, homeDir: join(fakeWorktree, 'empty-home') },
    )
    assert.equal(discoveredLib.url, 'http://127.0.0.1:3182')
    assert.equal(discoveredLib.token, 'tok-lib-live')

    // Unknown method -> -32601
    const unknownMethod = await handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 91,
      method: 'resources/list',
    })
    assert.equal(unknownMethod.error.code, -32601)

    // Unknown tool -> -32602
    const unknownTool = await handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 92,
      method: 'tools/call',
      params: { name: 'uaw_nonexistent_tool', arguments: {} },
    })
    assert.equal(unknownTool.error.code, -32602)
  } finally {
    await rm(fakeWorktree, { recursive: true, force: true })
  }
})

test('ChatGPT Companion Extension detectHumanIntervention catches Turnstile/login/rate-limit and allows normal composer', async () => {
  const contentSrc = await readFile(join(EXT_DIR, 'content.js'), 'utf8')
  const sandbox = { URL }
  vm.createContext(sandbox)
  vm.runInContext(contentSrc, sandbox)
  const api = sandbox.__UAW_CHATGPT_EXTRACTOR__
  const { h } = createMockDom()

  const makeDoc = (rootEl, title, url) => ({
    title,
    URL: url,
    body: rootEl,
    querySelector: (s) => rootEl.querySelector(s),
    querySelectorAll: (s) => rootEl.querySelectorAll(s),
  })

  // 1. Cloudflare Turnstile iframe
  const turnstileRoot = h('body', {}, [
    h('main', {}, [
      h('iframe', {
        src: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile',
        title: 'Widget containing a Cloudflare security challenge',
      }),
    ]),
  ])
  const turnstileCheck = api.detectHumanIntervention(
    makeDoc(turnstileRoot, 'ChatGPT', 'https://chatgpt.com/'),
    { href: 'https://chatgpt.com/' },
  )
  assert.equal(turnstileCheck.required, true)
  assert.match(turnstileCheck.reason, /人机验证|Cloudflare|Turnstile/i)

  // 2. Login button wall without active composer
  const loginRoot = h('body', {}, [
    h('main', {}, [
      h('h1', {}, ['Welcome back']),
      h('button', { 'data-testid': 'login-button' }, ['Log in']),
    ]),
  ])
  const loginCheck = api.detectHumanIntervention(
    makeDoc(loginRoot, 'ChatGPT', 'https://chatgpt.com/'),
    { href: 'https://chatgpt.com/' },
  )
  assert.equal(loginCheck.required, true)
  assert.match(loginCheck.reason, /登录/)

  // 3. Auth login URL
  const authUrlCheck = api.detectHumanIntervention(
    makeDoc(h('body', {}, []), 'Log in', 'https://chatgpt.com/auth/login'),
    { href: 'https://chatgpt.com/auth/login' },
  )
  assert.equal(authUrlCheck.required, true)

  // 4. Rate limit banner without composer
  const capRoot = h('body', {}, [
    h('main', {}, [
      h('div', {}, ["You've reached the current usage cap for GPT-5. Please try again later."]),
    ]),
  ])
  const capCheck = api.detectHumanIntervention(
    makeDoc(capRoot, 'ChatGPT', 'https://chatgpt.com/c/123'),
    { href: 'https://chatgpt.com/c/123' },
  )
  assert.equal(capCheck.required, true)
  assert.match(capCheck.reason, /额度|频率/)

  // 5. Normal logged-in ChatGPT page with active ProseMirror composer
  const normalRoot = h('body', {}, [
    h('main', {}, [
      h('section', { 'data-testid': 'conversation-turn-1', 'data-turn': 'user' }, [
        h('div', { class: 'whitespace-pre-wrap' }, ['Hello ChatGPT']),
      ]),
      h('form', {}, [
        h('div', { id: 'prompt-textarea', class: 'ProseMirror', contenteditable: 'true' }, []),
        h('button', { 'data-testid': 'send-button' }, ['Send']),
      ]),
    ]),
  ])
  const normalCheck = api.detectHumanIntervention(
    makeDoc(normalRoot, 'ChatGPT', 'https://chatgpt.com/c/123'),
    { href: 'https://chatgpt.com/c/123' },
  )
  assert.equal(normalCheck.required, false)
})

test('Phase 3 bidirectional /companion/chatgpt/poll + /event round-trip and live stdio MCP uaw_consult_agent(chatgpt-web)', async () => {
  const ctx = await setupCompanionHarness()
  const { url, token, runtimeFile } = ctx.info
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  }

  const child = spawn(process.execPath, [MCP_SCRIPT], {
    env: {
      ...process.env,
      UAW_BRIDGE_URL: '',
      UAW_BRIDGE_TOKEN: '',
      UAW_RUNTIME_FILE: runtimeFile,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const client = createStdioMcpClient(child, 'newline')

  let stopMockExt = false
  let mockMode = 'success' // 'success' | 'human_required'
  const receivedCommands = []

  // Simulated Chrome v0.3.0 extension background poll loop
  const extLoopPromise = (async () => {
    while (!stopMockExt) {
      let pollRes
      try {
        pollRes = await fetch(`${url}/companion/chatgpt/poll`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            waitMs: 500,
            extensionVersion: '0.3.0',
            tabs: [
              {
                tabId: 101,
                url: 'https://chatgpt.com/',
                conversationId: '',
                title: 'ChatGPT',
                hasComposer: true,
                busy: false,
              },
            ],
          }),
        })
      } catch {
        break
      }
      if (!pollRes.ok) break
      const data = await pollRes.json()
      const cmd = data.command
      if (!cmd) continue
      receivedCommands.push(cmd)

      if (cmd.type === 'send_prompt') {
        if (mockMode === 'human_required') {
          await fetch(`${url}/companion/chatgpt/event`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              commandId: cmd.commandId,
              sessionId: cmd.sessionId,
              event: 'human_required',
              code: 'HUMAN_INTERVENTION_REQUIRED',
              error: '检测到 Cloudflare Turnstile 人机验证，请切回 Chrome 手动完成。',
            }),
          })
          continue
        }

        await fetch(`${url}/companion/chatgpt/event`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            commandId: cmd.commandId,
            sessionId: cmd.sessionId,
            event: 'started',
            url: 'https://chatgpt.com/',
          }),
        })

        const chunk1 = '<optimized_prompt>\nDesign a bidirectional loopback Chrome bridge with strict zero-cookie isolation'
        const chunk2 = ' and fail-closed human verification handback.\n</optimized_prompt>\n<rationale>\nAdded explicit security invariants and acceptance checks.\n</rationale>'

        await fetch(`${url}/companion/chatgpt/event`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            commandId: cmd.commandId,
            sessionId: cmd.sessionId,
            event: 'delta',
            text: chunk1,
            url: 'https://chatgpt.com/c/live-web-consult-1',
            conversationId: 'live-web-consult-1',
            title: 'Bridge Architecture Consult',
            model: 'gpt-5',
          }),
        })

        await fetch(`${url}/companion/chatgpt/event`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            commandId: cmd.commandId,
            sessionId: cmd.sessionId,
            event: 'completed',
            text: chunk1 + chunk2,
            url: 'https://chatgpt.com/c/live-web-consult-1',
            conversationId: 'live-web-consult-1',
            title: 'Bridge Architecture Consult',
            model: 'gpt-5',
            messages: [
              { role: 'user', content: cmd.prompt },
              { role: 'assistant', content: chunk1 + chunk2 },
            ],
          }),
        })
      }
    }
  })()

  try {
    // Wait briefly until first poll registers live extension presence
    const deadline = Date.now() + 3000
    let healthData = null
    while (Date.now() < deadline) {
      const hRes = await fetch(`${url}/companion/health`, { headers: authHeaders })
      healthData = await hRes.json()
      if (healthData.bridgeConnected) break
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.equal(healthData.bridgeConnected, true)
    assert.equal(healthData.openTabCount, 1)
    assert.equal(healthData.extensionVersion, '0.3.0')

    // 1. Initialize MCP server and confirm `chatgpt-web` is in uaw_consult_agent target_provider enum
    await client.request(20, 'initialize', { protocolVersion: '2025-03-26' })
    const listRes = await client.request(21, 'tools/list')
    const consultTool = listRes.result.tools.find((t) => t.name === 'uaw_consult_agent')
    assert.ok(consultTool)
    assert.deepEqual(consultTool.inputSchema.properties.target_provider.enum, [
      'antigravity',
      'codex',
      'chatgpt-web',
    ])

    // 2. Live stdio MCP call: uaw_consult_agent(target_provider: "chatgpt-web")
    const consultRes = await client.request(22, 'tools/call', {
      name: 'uaw_consult_agent',
      arguments: {
        target_provider: 'chatgpt-web',
        prompt: '帮我把这段架构设计需求优化成清晰 Prompt',
        purpose: 'optimize_prompt',
      },
    })
    assert.equal(consultRes.result.isError, undefined)
    const text = consultRes.result.content[0].text
    assert.match(text, /Cross-Agent Consultation Result \(chatgpt-web\)/)
    assert.match(text, /## Optimized Prompt/)
    assert.match(text, /bidirectional loopback Chrome bridge with strict zero-cookie isolation/)
    assert.match(text, /## Rationale/)
    assert.match(text, /explicit security invariants/)
    assert.equal(receivedCommands.length, 1)
    assert.equal(receivedCommands[0].type, 'send_prompt')
    assert.equal(receivedCommands[0].newChat, true)

    // 3. Human-intervention abort path: verify MCP tool reports clear isError when Turnstile/login triggers
    mockMode = 'human_required'
    const humanRes = await client.request(23, 'tools/call', {
      name: 'uaw_consult_agent',
      arguments: {
        target_provider: 'chatgpt-web',
        prompt: 'trigger human verification path',
        purpose: 'second_opinion',
      },
    })
    assert.equal(humanRes.result.isError, true)
    assert.match(humanRes.result.content[0].text, /Turnstile|人机验证/i)

    assert.deepEqual(client.getParseErrors(), [])
    assert.deepEqual(client.getUnexpectedMessages(), [])
  } finally {
    stopMockExt = true
    await client.close()
    await ctx.cleanup()
    await extLoopPromise.catch(() => {})
  }
})

test('ChatGPT Companion Extension v0.3.1 extracts stripped late-2026 assistant replies (AST data-start, Thread-Sibling Discovery, data-markdown-text-style, and Strategy 7 Live Diff)', async () => {
  const contentSrc = await readFile(join(EXT_DIR, 'content.js'), 'utf8')
  const sandbox = { URL }
  vm.createContext(sandbox)
  vm.runInContext(contentSrc, sandbox)
  const api = sandbox.__UAW_CHATGPT_EXTRACTOR__
  const { h } = createMockDom()

  const makeDoc = (rootEl, title, url) => ({
    title,
    URL: url,
    body: rootEl,
    querySelector: (s) => rootEl.querySelector(s),
    querySelectorAll: (s) => rootEl.querySelectorAll(s),
  })

  // Case 1: Exact stripped 2026 DOM from user bug report (#61) — ZERO role/turn/article/section/.markdown/.prose,
  //         ONLY .whitespace-pre-wrap user bubble + <p data-start="0" data-end="25"> + <pre><code> assistant reply
  const strippedAstRoot = h('body', {}, [
    h('main', {}, [
      h('div', { class: 'thread' }, [
        h('div', {}, [h('div', { class: 'whitespace-pre-wrap' }, ['hello'])]),
        h('div', {}, [
          h('div', { class: 'reply-box' }, [
            h('p', { 'data-start': '0', 'data-end': '25' }, ['Hi there! How can I help?']),
            h('pre', {}, [h('code', {}, ['const x = 1'])]),
          ]),
        ]),
      ]),
      h('form', {}, [
        h('div', { id: 'prompt-textarea', contenteditable: 'true', class: 'ProseMirror' }, []),
        h('button', { 'data-testid': 'send-button' }, ['Send']),
      ]),
    ]),
  ])

  const astRes = api.extractConversationWithDiagnostics(
    makeDoc(strippedAstRoot, 'Greeting exchange - ChatGPT', 'https://chatgpt.com/c/6b145ec9-ast'),
    { href: 'https://chatgpt.com/c/6b145ec9-ast' },
  )
  assert.equal(astRes.conversation.messages.length, 2)
  assert.equal(astRes.conversation.messages[0].role, 'user')
  assert.equal(astRes.conversation.messages[0].content, 'hello')
  assert.equal(astRes.conversation.messages[1].role, 'assistant')
  assert.match(astRes.conversation.messages[1].content, /Hi there! How can I help\?/)
  assert.match(astRes.conversation.messages[1].content, /```\nconst x = 1\n```/)
  assert.equal(astRes.diagnostics.userCount, 1)
  assert.equal(astRes.diagnostics.assistantCount, 1)
  assert.equal(astRes.diagnostics.mainChildCount, 2)
  assert.ok(Array.isArray(astRes.diagnostics.sampleTurnAttrs))

  // Case 2: Ultra-stripped DOM (EVEN data-start/data-end removed) -> Strategy 6 Universal Thread-Sibling Discovery
  const ultraStrippedRoot = h('body', {}, [
    h('main', {}, [
      h('div', { class: 'thread-list-xyz' }, [
        h('div', { class: 'row-a' }, [h('div', { class: 'whitespace-pre-wrap' }, ['hello'])]),
        h('div', { class: 'row-b' }, [
          h('div', { class: 'reply-box' }, [
            h('p', {}, ['Hello! I am rendered without any data-* or markdown classes.']),
            h('pre', {}, [h('code', {}, ['const y = 2'])]),
          ]),
        ]),
      ]),
      h('form', {}, [
        h('div', { id: 'prompt-textarea', contenteditable: 'true', class: 'ProseMirror' }, []),
      ]),
    ]),
  ])
  const siblingRes = api.extractConversationWithDiagnostics(
    makeDoc(ultraStrippedRoot, 'Greeting exchange', 'https://chatgpt.com/c/6b145ec9-sibling'),
    { href: 'https://chatgpt.com/c/6b145ec9-sibling' },
  )
  assert.equal(siblingRes.diagnostics.strategy, 'thread-sibling-discovery')
  assert.equal(siblingRes.conversation.messages.length, 2)
  assert.equal(siblingRes.conversation.messages[0].role, 'user')
  assert.equal(siblingRes.conversation.messages[0].content, 'hello')
  assert.equal(siblingRes.conversation.messages[1].role, 'assistant')
  assert.match(siblingRes.conversation.messages[1].content, /rendered without any data-\* or markdown classes/)
  assert.match(siblingRes.conversation.messages[1].content, /```\nconst y = 2\n```/)

  // Case 3: Late-2026 [data-markdown-text-style="assistant-message"] + [data-d-default-strong] + [data-d-font-style="italic"]
  const styleAttrRoot = h('body', {}, [
    h('main', {}, [
      h('div', { 'data-chatgpt-selection-message-id': 'u-99' }, [
        h('div', { class: 'whitespace-pre-wrap' }, ['Summarize KV cache']),
      ]),
      h('div', { 'data-chatgpt-selection-message-id': 'a-99' }, [
        h('div', { 'data-markdown-text-style': 'assistant-message' }, [
          h('p', {}, [
            h('span', { 'data-d-default-strong': 'true' }, ['PagedAttention']),
            ' reduces ',
            h('span', { 'data-d-font-style': 'italic' }, ['fragmentation']),
            '.',
          ]),
        ]),
      ]),
    ]),
  ])
  const styleRes = api.extractConversationWithDiagnostics(
    makeDoc(styleAttrRoot, 'KV Cache', 'https://chatgpt.com/c/kv-2026'),
    { href: 'https://chatgpt.com/c/kv-2026' },
  )
  assert.equal(styleRes.conversation.messages.length, 2)
  assert.equal(styleRes.conversation.messages[0].role, 'user')
  assert.equal(styleRes.conversation.messages[1].role, 'assistant')
  assert.equal(styleRes.conversation.messages[1].content, '**PagedAttention** reduces *fragmentation*.')

  // Case 4: Strategy 7 Live Pre-Send vs Post-Send Progress Extraction (detects newly appended reply cleanly)
  const liveThread = h('div', { class: 'live-thread' }, [])
  const liveRoot = h('body', {}, [
    h('main', {}, [
      liveThread,
      h('form', {}, [
        h('div', { id: 'prompt-textarea', contenteditable: 'true', class: 'ProseMirror' }, []),
      ]),
    ]),
  ])
  const liveDoc = makeDoc(liveRoot, 'ChatGPT', 'https://chatgpt.com/')
  const baseline = {
    prompt: 'hello',
    beforeAssistantCount: 0,
    beforeLastAssistantText: '',
    beforeBlockTexts: api.snapshotMainNonComposerBlocks(liveDoc),
    sawStopButton: false,
  }

  // Step 4a: User prompt + transient "Thinking..." placeholder appear -> must NOT prematurely emit placeholder
  const userTurnEl = h('div', {}, [h('span', {}, ['hello'])])
  userTurnEl.parentNode = liveThread
  const thinkingEl = h('div', {}, [h('span', {}, ['Thinking...'])])
  thinkingEl.parentNode = liveThread
  liveThread.childNodes.push(userTurnEl, thinkingEl)

  const tickThinking = api.extractLiveReplyProgress(liveDoc, { href: 'https://chatgpt.com/' }, baseline)
  assert.equal(tickThinking.replyText, '')

  // Step 4b: Real assistant reply replaces placeholder (even with zero semantic classes/attributes!)
  liveThread.childNodes.pop()
  const replyEl = h('div', {}, [h('p', {}, ['Hi! How can I help you today?'])])
  replyEl.parentNode = liveThread
  liveThread.childNodes.push(replyEl)

  const tickReply = api.extractLiveReplyProgress(
    liveDoc,
    { href: 'https://chatgpt.com/c/live-greeting-1' },
    baseline,
  )
  assert.equal(tickReply.replyText, 'Hi! How can I help you today?')
})




test('visible ChatGPT response bodies retain writing blocks, code and math without reading a cached conversation', async () => {
  const sandbox = { URL }
  vm.runInNewContext(await readFile(join(EXT_DIR, 'content.js'), 'utf8'), sandbox)
  const api = sandbox.__UAW_CHATGPT_EXTRACTOR__
  const { h } = createMockDom()
  const user = (id, text) => h('div', { 'data-accepted-prompt-id': id }, [
    h('div', { 'data-user-message-bubble': 'true' }, [text]),
  ])
  const assistant = (id, children) => h('div', { 'data-chatgpt-assistant-response': '' }, [
    h('div', { 'data-response-body': id }, [h('div', { 'data-markdown-text-style': 'assistant-message' }, children)]),
  ])
  const staleStop = h('button', { 'aria-label': '停止' })
  const cached = h('main', {}, [user('cached', 'old draft'), staleStop])
  cached.checkVisibility = staleStop.checkVisibility = () => false
  const prompt = 'format this'
  const input = h('div', { contenteditable: 'true' }, ['unsent draft'])
  const current = h('main', {}, [
    user('u1', prompt),
    assistant('a1', [
      h('p', {}, [h('span', { 'data-d-default-strong': '' }, [h('strong', {}, ['Intro'])])]),
      h('div', { 'data-markdown-copy': 'rich-block', 'data-markdown-copy-text': '## Document\n\n- item' }, [
        h('button', {}, ['Open editor']),
        h('div', { contenteditable: 'true', class: 'ProseMirror' }, ['duplicate editor text']),
      ]),
      h('div', { 'data-markdown-copy': 'code-block' }, [
        h('div', { 'data-markdown-copy': 'exclude' }, ['Run']),
        h('div', { class: 'cm-content', 'data-language': 'js' }, [
          h('div', { class: 'cm-line' }, ['let a = 1  ']),
          h('div', { class: 'cm-line' }, []),
          h('div', { class: 'cm-line' }, []),
          h('div', { class: 'cm-line' }, ['  a++']),
        ]),
      ]),
      h('span', { class: 'katex' }, [h('annotation', { encoding: 'application/x-tex' }, ['a^2'])]),
      h('p', {}, ['End']),
    ]),
    h('form', {}, [input, h('button', { 'aria-label': '开始语音' }, [h('svg', {}, [h('rect')])])]),
  ])
  const doc = h('body', {}, [cached, current])
  const loc = { href: 'https://chatgpt.com/c/test-visible' }
  const { conversation, diagnostics } = api.extractConversationWithDiagnostics(doc, loc)
  assert.equal(diagnostics.strategy, 'response-bodies')
  assert.deepEqual(Array.from(conversation.messages, m => [m.id, m.role]), [['u1', 'user'], ['a1', 'assistant']])
  const reply = conversation.messages[1].content
  assert.match(reply, /^\*\*Intro\*\*\n\n## Document\n\n- item\n\n```js\nlet a = 1  \n\n\n  a\+\+\n```\n\n\$a\^2\$\n\nEnd$/)
  assert.equal(api.findComposerElement(doc), input)
  assert.equal(api.findStopButton(doc), null)
  staleStop.checkVisibility = () => true
  assert.equal(api.findStopButton(doc), staleStop)
  assert.equal(api.extractLiveReplyProgress(doc, loc, { prompt, beforeUserId: 'u1' }).replyText, '')
  assert.equal(api.extractLiveReplyProgress(doc, loc, { prompt, beforeUserId: 'other' }).replyText, reply)
  const loadingWidget = h('div', { 'data-client-defined-widget': 'writing_block' })
  const body = current.querySelector('[data-response-body]')
  body.childNodes.push(loadingWidget)
  assert.equal(api.extractLiveReplyProgress(doc, loc, { prompt }).pendingContent, true)
  sandbox.setTimeout = (callback) => {
    loadingWidget.childNodes.push(h('div', {
      'data-markdown-copy': 'rich-block', 'data-markdown-copy-text': '## Hydrated document',
    }))
    queueMicrotask(callback)
  }
  const synced = await api.extractConversationForSync(doc, new URL(loc.href))
  assert.match(synced.conversation.messages.at(-1).content, /## Hydrated document$/)
  current.childNodes.push(user('u2', prompt))
  assert.equal(api.extractLiveReplyProgress(doc, loc, { prompt, beforeUserId: 'u1' }).replyText, '')
})

test('companion worker performs an immediate poll then long-polls, and health refreshes the saved connection', async () => {
  const waits = []
  const timers = []
  let nextPoll
  const state = { bridgeUrl: 'http://127.0.0.1:3084', token: 'test-token' }
  const sandbox = {
    URL, AbortController, clearTimeout() {},
    setTimeout(callback, ms) { if (ms === 80) timers.push(callback) },
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      storage: { local: { get: async () => state } }, tabs: { query: async () => [] },
    },
    fetch: async (url, options) => {
      if (url.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ ok: true }) }
      waits.push(JSON.parse(options.body).waitMs)
      return new Promise(resolve => { nextPoll = resolve })
    },
  }
  const ctx = vm.createContext(sandbox)
  vm.runInContext(await readFile(join(EXT_DIR, 'background.js'), 'utf8'), ctx)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  await tick()
  assert.deepEqual(waits, [0])
  await vm.runInContext('testConnection({ token: "another" })', ctx)
  assert.equal(vm.runInContext('bridgeRuntime.connected', ctx), false)
  await vm.runInContext('testConnection()', ctx)
  assert.equal(vm.runInContext('bridgeRuntime.connected', ctx), true)
  nextPoll({ ok: true, status: 200, json: async () => ({ command: null }) })
  await tick()
  timers.shift()()
  await tick()
  assert.deepEqual(waits, [0, 15000])
})
