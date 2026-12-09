import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgentHub } from '../agent-hub/hub.mjs'
import { apply as applyAgentHub } from '../agent-hub/index.mjs'
import {
  readUploadedAsset,
  resolveUploadedAssetMeta,
  saveUploadedAttachment,
} from '../agent-hub/workspace-fs.mjs'
import {
  AntigravityProvider,
  extractAcpContentAttachments,
} from '../agent-plugins/antigravity/index.mjs'
import { ChatGptWebProvider } from '../agent-plugins/chatgpt-web/index.mjs'
import { normalizeCodexItem } from '../agent-plugins/codex/index.mjs'
import {
  buildDshImageAssetUrl,
  DshProvider,
  normalizeDshEventsToTurns,
} from '../agent-plugins/dsh/index.mjs'

// Minimal valid 1x1 PNG bytes
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const TINY_PNG_BUF = Buffer.from(TINY_PNG_BASE64, 'base64')

test('saveUploadedAttachment infers extension for extensionless clipboard images and resolveUploadedAssetMeta validates scope', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-upload-test-'))
  try {
    const saved = await saveUploadedAttachment(dir, {
      name: 'attachment',
      mimeType: 'image/png',
      dataBase64: `data:image/png;base64,${TINY_PNG_BASE64}`,
    })
    assert.equal(saved.isImage, true)
    assert.equal(saved.kind, 'image')
    assert.equal(saved.name, 'attachment.png')
    assert.equal(saved.mimeType, 'image/png')
    assert.match(saved.assetUrl, /^api\/uaw\.asset\?id=[a-f0-9-]{36}&name=attachment\.png$/)

    const readBack = await readUploadedAsset(dir, saved.id, saved.name)
    assert.equal(readBack.mimeType, 'image/png')
    assert.deepEqual(readBack.buffer, TINY_PNG_BUF)

    const meta = resolveUploadedAssetMeta(dir, saved.path)
    assert.ok(meta)
    assert.equal(meta.id, saved.id)
    assert.equal(meta.assetUrl, saved.assetUrl)
    assert.equal(meta.isImage, true)

    // image/jpg normalizes to image/jpeg
    const savedJpg = await saveUploadedAttachment(dir, {
      name: 'clipboard',
      mimeType: 'image/jpg',
      dataBase64: TINY_PNG_BASE64,
    })
    assert.equal(savedJpg.mimeType, 'image/jpeg')
    assert.equal(savedJpg.name, 'clipboard.jpg')

    // Paths outside uploadRoot or traversal paths are rejected
    assert.equal(resolveUploadedAssetMeta(dir, '/etc/passwd'), null)
    assert.equal(resolveUploadedAssetMeta(dir, join(dir, '..', 'escape.png')), null)
    assert.equal(resolveUploadedAssetMeta(dir, join(dir, 'not-a-uuid', 'a.png')), null)
    assert.equal(resolveUploadedAssetMeta(dir, join(dir, saved.id, 'nested', 'a.png')), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Antigravity ACP replay extracts image, resource, and multi-chunk user_message attachments', () => {
  const atts = extractAcpContentAttachments([
    { type: 'text', text: 'look' },
    { type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64, name: 'shot.png' },
    { type: 'resource_link', uri: 'file:///tmp/diagram.webp', mimeType: 'image/webp', name: 'diagram.webp' },
    {
      type: 'resource',
      resource: { uri: 'file:///tmp/inline.jpg', mimeType: 'image/jpeg', blob: TINY_PNG_BASE64 },
    },
  ])
  assert.equal(atts.length, 3)
  assert.equal(atts[0].isImage, true)
  assert.equal(atts[0].name, 'shot.png')
  assert.equal(atts[0].dataUrl, `data:image/png;base64,${TINY_PNG_BASE64}`)
  assert.equal(atts[1].isImage, true)
  assert.equal(atts[1].path, '/tmp/diagram.webp')
  assert.equal(atts[2].isImage, true)
  assert.equal(atts[2].dataUrl, `data:image/jpeg;base64,${TINY_PNG_BASE64}`)

  const provider = new AntigravityProvider()
  const collector = { turns: [], currentTurn: null, lastKind: '', lastMsg: null, lastThought: null }

  // Turn 1: text chunk followed by image chunk
  provider._collectReplayUpdate(collector, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: '看看这张图' },
  })
  provider._collectReplayUpdate(collector, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 },
  })
  provider._collectReplayUpdate(collector, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '这是一张图片。' },
  })

  // Turn 2: image-only user message (no text chunk)
  provider._collectReplayUpdate(collector, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 },
  })
  provider._collectReplayUpdate(collector, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '收到纯图消息。' },
  })

  assert.equal(collector.turns.length, 2)
  assert.equal(collector.turns[0].items[0].text, '看看这张图')
  assert.equal(collector.turns[0].items[0].attachments.length, 1)
  assert.equal(collector.turns[0].items[0].attachments[0].isImage, true)
  assert.equal(collector.turns[1].items[0].text, '')
  assert.equal(collector.turns[1].items[0].attachments.length, 1)
  assert.equal(collector.turns[1].items[0].attachments[0].isImage, true)
})

test('DshProvider preserves durable DSH image assetUrl on history replay and normalizes image/jpg in _buildPromptContent', async () => {
  const sha = 'sha256:' + 'a'.repeat(64)
  const assetUrl = buildDshImageAssetUrl({
    attachmentId: sha,
    mediaType: 'image/png',
    bytes: TINY_PNG_BUF.length,
    width: 1,
    height: 1,
    name: 'pasted.png',
  })
  assert.ok(assetUrl.startsWith('api/uaw.asset?source=dsh&'))

  const turns = normalizeDshEventsToTurns([
    { type: 'turn/start', seq: 1, time: 1700000000000, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: 1700000000010,
      data: {
        id: 'u-1',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: '请帮我分析这张图' },
          {
            type: 'image',
            attachment: {
              attachmentId: sha,
              mediaType: 'image/png',
              bytes: TINY_PNG_BUF.length,
              width: 1,
              height: 1,
              name: 'pasted.png',
            },
          },
        ],
      },
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: 1700000000020,
      data: { turn: 1, message: { id: 'a-1', content: [{ type: 'text', text: '好的' }] } },
    },
    { type: 'turn/end', seq: 4, time: 1700000000030, data: { turn: 1 } },
  ])
  assert.equal(turns.length, 1)
  const userItem = turns[0].items.find((it) => it.type === 'user_message')
  assert.ok(userItem)
  assert.equal(userItem.attachments.length, 1)
  assert.equal(userItem.attachments[0].isImage, true)
  assert.equal(userItem.attachments[0].kind, 'image')
  assert.equal(userItem.attachments[0].id, sha)
  assert.equal(userItem.attachments[0].assetUrl, assetUrl)

  const dir = await mkdtemp(join(tmpdir(), 'uaw-dsh-img-'))
  try {
    const jpgPath = join(dir, 'photo.jpg')
    await writeFile(jpgPath, TINY_PNG_BUF)
    const dsh = new DshProvider({})
    const blocks = await dsh._buildPromptContent({
      text: '看看',
      attachments: [{ path: jpgPath, mimeType: 'image/jpg', name: 'photo.jpg', isImage: true }],
    })
    assert.equal(blocks.length, 2)
    assert.equal(blocks[1].type, 'image')
    assert.equal(blocks[1].mediaType, 'image/jpeg')
    assert.equal(blocks[1].data, TINY_PNG_BASE64)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AgentHub persists & hydrates pasted images across session switches and restarts when providers strip or degrade attachments', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-img-hub-'))
  const dataDir = join(dir, 'uaw')
  const externalImgPath = join(dir, 'external-cli-shot.png')
  await writeFile(externalImgPath, TINY_PNG_BUF)

  function createLossyProvider(id, mode = 'drop_all') {
    const sessions = new Map()
    let hostApi = null
    return {
      id,
      name: `Mock ${id}`,
      shortName: id,
      protocol: 'mock/1.0',
      capabilities: {
        sessionList: true,
        sessionResume: true,
        sessionFork: true,
        turnRevert: mode === 'codex_revert',
        streaming: true,
        imageAttachments: true,
      },
      init(api) {
        hostApi = api
      },
      async getRuntimeStatus() {
        return { state: 'ready', available: true, authenticated: true }
      },
      async getConfig() {
        return {
          source: `mock:${id}`,
          current: { model: 'default', effort: '', mode: 'default', sandbox: '' },
          models: [],
          efforts: [],
          modes: [],
          sandboxes: [],
        }
      },
      async listSessions() {
        return [...sessions.values()]
      },
      async createSession({ cwd, title }) {
        const nativeSessionId = `${id}-s-${sessions.size + 1}`
        const rec = { nativeSessionId, title: title || nativeSessionId, cwd, status: 'idle', turns: [] }
        sessions.set(nativeSessionId, rec)
        return { ...rec, turns: [] }
      },
      async loadSession(nativeSessionId) {
        const rec = sessions.get(nativeSessionId)
        if (!rec) throw new Error(`Missing ${nativeSessionId}`)
        // Return deep copy simulating fresh reload from provider backend
        return {
          ...rec,
          turns: rec.turns.map((t, idx) => ({
            ...t,
            // Simulate ACP replay generating brand-new turn IDs on reload!
            id: mode === 'codex_revert' ? t.id : `replay-turn-${idx + 1}`,
            items: t.items.map((it) => ({ ...it })),
          })),
        }
      },
      async forkSession(nativeSessionId) {
        const src = sessions.get(nativeSessionId)
        const forkedId = `${nativeSessionId}-fork`
        sessions.set(forkedId, {
          ...src,
          nativeSessionId: forkedId,
          turns: src.turns.map((t) => ({ ...t, items: t.items.map((it) => ({ ...it })) })),
        })
        return this.loadSession(forkedId)
      },
      async revertTurn(nativeSessionId, beforeTurnId) {
        const rec = sessions.get(nativeSessionId)
        const idx = rec.turns.findIndex((t) => t.id === beforeTurnId)
        if (idx >= 0) rec.turns = rec.turns.slice(0, idx)
        return this.loadSession(nativeSessionId)
      },
      async sendPrompt(nativeSessionId, input) {
        const rec = sessions.get(nativeSessionId)
        const turnId = `live-turn-${rec.turns.length + 1}`
        const userText = String(input.displayText ?? input.text ?? '')

        // What provider emits live vs what it persists for reload:
        let storedUserItem
        if (mode === 'drop_all') {
          // Simulates Antigravity ACP replay dropping all image blocks completely
          storedUserItem = { id: `u-${turnId}`, type: 'user_message', text: userText }
        } else if (mode === 'omit_image_only_user') {
          // Simulates provider skipping user_message completely when text is empty
          storedUserItem = userText
            ? { id: `u-${turnId}`, type: 'user_message', text: userText }
            : null
        } else if (mode === 'inline_base64') {
          // Simulates Antigravity ACP replaying heavy raw base64 dataUrl without assetUrl
          storedUserItem = {
            id: `u-${turnId}`,
            type: 'user_message',
            text: userText,
            attachments: (input.attachments || []).map(() => ({
              kind: 'image',
              isImage: true,
              name: 'image',
              mimeType: 'image/png',
              dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
            })),
          }
        } else if (mode === 'codex_local_image' || mode === 'codex_revert') {
          // Simulates Codex normalizeCodexItem returning localImage without assetUrl
          const rawBlocks = []
          if (userText) rawBlocks.push({ type: 'text', text: userText })
          for (const att of input.attachments || []) {
            if (att.path) rawBlocks.push({ type: 'localImage', path: att.path })
          }
          storedUserItem = normalizeCodexItem({ id: `u-${turnId}`, type: 'userMessage', content: rawBlocks })
        }

        const turn = {
          id: turnId,
          status: 'completed',
          items: [
            ...(storedUserItem ? [storedUserItem] : []),
            { id: `a-${turnId}`, type: 'assistant_message', text: `Reply to ${turnId}` },
          ],
        }
        rec.turns.push(turn)

        hostApi?.emitSessionEvent('local', nativeSessionId, {
          type: 'turn.started',
          turnId,
          initialItems: storedUserItem ? [{ ...storedUserItem }] : [],
        })
        hostApi?.emitSessionEvent('local', nativeSessionId, {
          type: 'turn.completed',
          turnId,
          status: 'completed',
        })
        return { turnId }
      },
    }
  }

  const hub = new AgentHub({ defaultCwd: dir, dataDir, enableBridgeServer: false, enableScheduler: false })
  await hub.init()
  const agyLossy = createLossyProvider('antigravity', 'drop_all')
  const agyBase64 = createLossyProvider('agy-b64', 'inline_base64')
  const agyOmit = createLossyProvider('agy-omit', 'omit_image_only_user')
  const codexMock = createLossyProvider('codex', 'codex_revert')
  const d1 = hub.registerProvider(agyLossy)
  const d2 = hub.registerProvider(agyBase64)
  const d3 = hub.registerProvider(agyOmit)
  const d4 = hub.registerProvider(codexMock)

  try {
    const imgA = await hub.saveUpload({ name: 'shotA.png', mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 })
    const imgB = await hub.saveUpload({ name: 'shotB.png', mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 })
    const imgC = await hub.saveUpload({ name: 'shotC.png', mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 })

    // 1. Antigravity-like provider that drops images on session/load replay
    const s1 = await hub.createSession({ providerId: 'antigravity', cwd: dir, title: 'Session A' })
    const s2 = await hub.createSession({ providerId: 'antigravity', cwd: dir, title: 'Session B' })

    await hub.sendPrompt(s1.sessionKey, { text: '看看这张图', attachments: [imgA] })
    await hub.sendPrompt(s1.sessionKey, { text: '', attachments: [imgB] }) // image-only turn
    await hub.sendPrompt(s1.sessionKey, { text: '看看这张图', attachments: [imgC] }) // duplicate text with different image!

    // Switch to Session B, then switch back to Session A
    await hub.loadSession(s2.sessionKey)
    const reloadedA = await hub.loadSession(s1.sessionKey)
    assert.equal(reloadedA.turns.length, 3)
    assert.equal(reloadedA.turns[0].items[0].attachments.length, 1)
    assert.equal(reloadedA.turns[0].items[0].attachments[0].assetUrl, imgA.assetUrl)
    assert.equal(reloadedA.turns[1].items[0].text, '')
    assert.equal(reloadedA.turns[1].items[0].attachments.length, 1)
    assert.equal(reloadedA.turns[1].items[0].attachments[0].assetUrl, imgB.assetUrl)
    assert.equal(reloadedA.turns[2].items[0].attachments.length, 1)
    assert.equal(reloadedA.turns[2].items[0].attachments[0].assetUrl, imgC.assetUrl)

    // Fork preserves turnAttachments on reloaded fork too!
    const forkedA = await hub.forkSession(s1.sessionKey)
    const reloadedFork = await hub.loadSession(forkedA.sessionKey)
    assert.equal(reloadedFork.turns[0].items[0].attachments[0].assetUrl, imgA.assetUrl)
    assert.equal(reloadedFork.turns[2].items[0].attachments[0].assetUrl, imgC.assetUrl)

    // Simulate full server restart with a brand-new AgentHub sharing the same dataDir & provider
    const hubRestarted = new AgentHub({ defaultCwd: dir, dataDir, enableBridgeServer: false, enableScheduler: false })
    await hubRestarted.init()
    const dRestart = hubRestarted.registerProvider(agyLossy)
    try {
      const afterRestart = await hubRestarted.loadSession(s1.sessionKey)
      assert.equal(afterRestart.turns.length, 3)
      assert.equal(afterRestart.turns[0].items[0].attachments[0].assetUrl, imgA.assetUrl)
      assert.equal(afterRestart.turns[1].items[0].attachments[0].assetUrl, imgB.assetUrl)
      assert.equal(afterRestart.turns[2].items[0].attachments[0].assetUrl, imgC.assetUrl)
    } finally {
      dRestart()
      await hubRestarted.dispose()
    }

    // 2. Provider that replays raw base64 dataUrl -> upgraded to lightweight durable assetUrl
    const sb = await hub.createSession({ providerId: 'agy-b64', cwd: dir })
    await hub.sendPrompt(sb.sessionKey, { text: 'base64 replay', attachments: [imgA] })
    const reloadedB = await hub.loadSession(sb.sessionKey)
    assert.equal(reloadedB.turns[0].items[0].attachments.length, 1)
    assert.equal(reloadedB.turns[0].items[0].attachments[0].assetUrl, imgA.assetUrl)
    assert.equal(reloadedB.turns[0].items[0].attachments[0].dataUrl, undefined)

    // 3. Provider that omits user_message completely for an image-only turn -> synthetic user_message prepended
    const so = await hub.createSession({ providerId: 'agy-omit', cwd: dir })
    await hub.sendPrompt(so.sessionKey, { text: '', attachments: [imgB] })
    const reloadedO = await hub.loadSession(so.sessionKey)
    assert.equal(reloadedO.turns[0].items[0].type, 'user_message')
    assert.equal(reloadedO.turns[0].items[0].attachments[0].assetUrl, imgB.assetUrl)

    // 4. Codex localImage enrichment (both uploadDir & external local path) + Edit & Resend revert pruning
    const liveEvents = []
    const unsub = hub.subscribe((ev) => {
      if (ev.type === 'session.event' && ev.payload?.event?.type === 'turn.started') {
        liveEvents.push(ev.payload.event)
      }
    })
    const sc = await hub.createSession({ providerId: 'codex', cwd: dir })
    await hub.sendPrompt(sc.sessionKey, { text: 'turn 0', attachments: [imgA] })
    await hub.sendPrompt(sc.sessionKey, { text: 'turn 1', attachments: [imgB] })
    unsub()

    // Live SSE event already had assetUrl enriched for Codex localImage!
    assert.equal(liveEvents[0].initialItems[0].attachments[0].assetUrl, imgA.assetUrl)

    // Reloading Codex session also has assetUrl
    const reloadedC = await hub.loadSession(sc.sessionKey)
    assert.equal(reloadedC.turns[0].items[0].attachments[0].assetUrl, imgA.assetUrl)
    assert.equal(reloadedC.turns[1].items[0].attachments[0].assetUrl, imgB.assetUrl)

    // Edit & resend turn 1 WITHOUT attachment -> reverted turn 1's old imgB must NOT reappear
    await hub.editAndResendTurn(sc.sessionKey, { turnIndex: 1, text: 'turn 1 edited', attachments: [] })
    const afterRevertReload = await hub.loadSession(sc.sessionKey)
    assert.equal(afterRevertReload.turns.length, 2)
    assert.equal(afterRevertReload.turns[0].items[0].attachments[0].assetUrl, imgA.assetUrl)
    assert.equal(afterRevertReload.turns[1].items[0].text, 'turn 1 edited')
    assert.deepEqual(afterRevertReload.turns[1].items[0].attachments, [])

    // External localImage outside uploadDir gets a server-scoped token that serves verified image bytes
    const externalEnriched = hub._enrichAttachment({ kind: 'image', isImage: true, path: externalImgPath })
    assert.match(externalEnriched.assetUrl, /^api\/uaw\.asset\?local=[a-f0-9]{32}$/)
    const token = new URL(`http://127.0.0.1/${externalEnriched.assetUrl}`).searchParams.get('local')
    const localRead = await hub.readLocalImageAsset(token)
    assert.equal(localRead.mimeType, 'image/png')
    assert.deepEqual(localRead.buffer, TINY_PNG_BUF)
    await assert.rejects(() => hub.readLocalImageAsset('bad-token'), /无效/)
  } finally {
    d1()
    d2()
    d3()
    d4()
    await hub.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('ChatGptWebProvider persists user message attachments across reload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-cgpt-att-'))
  try {
    const provider = new ChatGptWebProvider({ dataDir: dir })
    const created = await provider.createSession({ title: 'Web Chat' })
    const rec = provider.storeData.sessions[created.nativeSessionId]
    rec.messages.push({
      id: 'u-1',
      role: 'user',
      text: 'See image',
      attachments: [
        { id: 'att-1', kind: 'image', isImage: true, name: 'pic.png', assetUrl: 'api/uaw.asset?id=1&name=pic.png' },
      ],
      createdAt: new Date().toISOString(),
    })
    await provider._save()

    // Reload from disk via a fresh provider instance
    const reloadedProvider = new ChatGptWebProvider({ dataDir: dir })
    const detail = await reloadedProvider.loadSession(created.nativeSessionId)
    assert.equal(detail.turns.length, 1)
    assert.equal(detail.turns[0].items[0].attachments.length, 1)
    assert.equal(detail.turns[0].items[0].attachments[0].assetUrl, 'api/uaw.asset?id=1&name=pic.png')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('/api/uaw.asset serves uploaded assets, DSH durable attachments, and scoped local image tokens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uaw-asset-route-'))
  const dataDir = join(dir, 'uaw')
  const externalImgPath = join(dir, 'cli-img.png')
  await writeFile(externalImgPath, TINY_PNG_BUF)

  const routes = new Map()
  let providedHub = null
  const effects = []
  const sha = 'sha256:' + 'b'.repeat(64)

  const mockCtx = {
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
        },
      },
    },
    attachments: {
      async readImage(ref) {
        if (ref.attachmentId !== sha) throw new Error('not found')
        return { ref, data: new Uint8Array(TINY_PNG_BUF) }
      },
    },
    get(key) {
      if (key === 'attachments') return mockCtx.attachments
      return null
    },
    provide(key, val) {
      if (key === 'agentHub') providedHub = val
    },
    effect(fn) {
      effects.push(fn)
    },
  }

  await applyAgentHub(mockCtx, { defaultCwd: dir, dataDir, enableDesktopBridge: false })
  try {
    const assetRoute = routes.get('/api/uaw.asset')
    assert.ok(assetRoute)

    // 1. Uploaded asset
    const uploaded = await providedHub.saveUpload({
      name: 'paste.png',
      mimeType: 'image/png',
      dataBase64: TINY_PNG_BASE64,
    })
    const res1 = await assetRoute.fetch(new Request(`http://127.0.0.1/${uploaded.assetUrl}`))
    assert.equal(res1.status, 200)
    assert.equal(res1.headers.get('Content-Type'), 'image/png')
    assert.deepEqual(Buffer.from(await res1.arrayBuffer()), TINY_PNG_BUF)

    // 2. DSH durable attachment
    const dshUrl = buildDshImageAssetUrl({
      attachmentId: sha,
      mediaType: 'image/png',
      bytes: TINY_PNG_BUF.length,
      width: 1,
      height: 1,
      name: 'dsh.png',
    })
    const res2 = await assetRoute.fetch(new Request(`http://127.0.0.1/${dshUrl}`))
    assert.equal(res2.status, 200)
    assert.equal(res2.headers.get('Content-Type'), 'image/png')
    assert.deepEqual(Buffer.from(await res2.arrayBuffer()), TINY_PNG_BUF)

    // Invalid DSH ref returns 400
    const resBadDsh = await assetRoute.fetch(
      new Request('http://127.0.0.1/api/uaw.asset?source=dsh&attachmentId=bad&mediaType=image/png&bytes=1&width=1&height=1'),
    )
    assert.equal(resBadDsh.status, 400)

    // 3. Server-minted local image token
    const localUrl = providedHub._registerLocalImageAsset(externalImgPath)
    const res3 = await assetRoute.fetch(new Request(`http://127.0.0.1/${localUrl}`))
    assert.equal(res3.status, 200)
    assert.equal(res3.headers.get('Content-Type'), 'image/png')
    assert.deepEqual(Buffer.from(await res3.arrayBuffer()), TINY_PNG_BUF)

    // Forged local token returns 404
    const resBadLocal = await assetRoute.fetch(new Request('http://127.0.0.1/api/uaw.asset?local=deadbeef'))
    assert.equal(resBadLocal.status, 404)
  } finally {
    for (const fn of effects) {
      const cleanup = fn()
      if (typeof cleanup === 'function') await cleanup()
    }
    await rm(dir, { recursive: true, force: true })
  }
})
