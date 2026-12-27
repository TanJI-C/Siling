/**
 * Cordis Plugin: `siling-mail-hub`
 *
 * Provides `ctx.mailHub`, mounts owner-authenticated Mail HTTP + SSE + Asset + OAuth routes
 * on DeepSeek Harness, and registers the Agent Chat Native `siling:mail` context &
 * `siling_mail` tool (strictly read + draft + triage-proposal only — zero direct send/delete).
 *
 * Lazy-loading optimization: defers importing `./hub.mjs` (SQLite store, account manager,
 * IMAP/SMTP helpers) until the first Mail HTTP/SSE/tool request or after the deferred
 * background sync timer (and skips background initialization completely when another live
 * `dsh` instance already holds `watcher.lock` for the shared mail database).
 */

import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { appendDiagnosticRecord, safeExtractStack, safeFormatError } from '../agent-hub/diagnostics-log.mjs'
import { MailDesktopNotifier } from './desktop-bridge.mjs'

export const name = 'siling-mail-hub'
export const inject = ['connection', 'sessions', 'workingDirectory', 'tools', 'systemPrompt']

export const MAIL_SESSION_RE = /^siling-mail-(?:global|thread-[a-f0-9]+)-[a-f0-9-]{36}$/

export function isMailSession(id) {
  return typeof id === 'string' && (MAIL_SESSION_RE.test(id) || /^siling-mail-[a-z0-9-]{12,}$/.test(id))
}

function anotherWatcherOwnsLock(dataDir) {
  try {
    const lockPath = join(dataDir, 'watcher.lock')
    if (!existsSync(lockPath)) return false
    const text = readFileSync(lockPath, 'utf8').trim()
    let pid = NaN
    if (text.startsWith('{')) {
      try {
        pid = Number(JSON.parse(text)?.pid)
      } catch {}
    } else {
      pid = Number.parseInt(text, 10)
    }
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function apply(ctx, config = {}) {
  const libraryRoot = config.libraryRoot || config.root || process.cwd()
  const dataDir = config.dataDir || join(libraryRoot, 'data/runtime/mail')
  const diagnosticsDir =
    config.diagnosticsDir || (process.env.DSH_HOME ? join(process.env.DSH_HOME, 'uaw') : dataDir)
  const enableBackgroundSync = config.enableBackgroundSync !== false

  let hubInstance = null
  let hubMod = null
  let hubPromise = null
  let desktopNotifier = null
  let disposed = false

  async function ensureHub({ activateWatchers = false } = {}) {
    if (hubInstance) {
      if (activateWatchers) hubInstance.ensureWatchersActive()
      return hubInstance
    }
    if (!hubPromise) {
      hubPromise = import('./hub.mjs')
        .then(async (mod) => {
          hubMod = mod
          const inst = new mod.MailHub({
            dataDir,
            libraryRoot,
            credentialBackend: config.credentialBackend,
            enableBackgroundSync,
            backgroundSyncDelayMs: 0,
          })
          await inst.init()
          if (disposed) {
            await inst.dispose()
            return inst
          }
          hubInstance = inst
          if (config.enableDesktopBridge === true || (config.enableDesktopBridge !== false && !config.credentialBackend)) {
            desktopNotifier = new MailDesktopNotifier({
              libraryRoot,
              bridgeFile: config.desktopBridgeFile || '',
              configFile: config.desktopConfigFile || '',
            })
            desktopNotifier.attach(inst)
          }
          return inst
        })
        .catch((err) => {
          hubPromise = null
          throw err
        })
    }
    const inst = await hubPromise
    if (activateWatchers) inst.ensureWatchersActive()
    return inst
  }

  // Provide a lazy service handle so Cordis `ctx.mailHub` stays available without eager boot cost.
  ctx.provide('mailHub', {
    ensureReady: () => ensureHub(),
    get instance() {
      return hubInstance
    },
  })

  // Deferred background watcher boot: skip loading MailHub completely if another
  // live DSH instance already holds `watcher.lock` for the shared mail database.
  let bgTimer = null
  if (enableBackgroundSync && !config.credentialBackend) {
    bgTimer = setTimeout(() => {
      bgTimer = null
      if (disposed || hubInstance || anotherWatcherOwnsLock(dataDir)) return
      void ensureHub({ activateWatchers: true }).catch((err) => {
        appendDiagnosticRecord(diagnosticsDir, {
          level: 'error',
          source: 'mail.bg-init',
          message: `Mail background watcher init failed: ${safeFormatError(err, 1024).split('\n', 1)[0]}`,
          stack: safeExtractStack(err),
        })
      })
    }, 20_000)
    bgTimer.unref?.()
  }

  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', async ({ agent }) => {
      if (isMailSession(agent?.session?.id)) {
        await ensureHub({ activateWatchers: true })
      }
    })
  }

  ctx.effect(() => () => {
    disposed = true
    if (bgTimer) {
      clearTimeout(bgTimer)
      bgTimer = null
    }
    if (desktopNotifier) {
      desktopNotifier.dispose()
      desktopNotifier = null
    }
    if (hubInstance) void hubInstance.dispose()
  })

  // 1. Real-time Server-Sent Events stream (`/api/mail.events`)
  ctx.connection.fetch.register({
    path: '/api/mail.events',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const hub = await ensureHub({ activateWatchers: true })
      const url = new URL(request.url)
      const sinceParam = url.searchParams.get('since') || request.headers.get('last-event-id') || '0'
      const sinceSeq = Number(sinceParam) || 0
      const encoder = new TextEncoder()
      let unsubscribe = null
      let heartbeat = null

      const stream = new ReadableStream({
        start(controller) {
          const write = (chunk) => {
            try {
              controller.enqueue(encoder.encode(chunk))
            } catch {
              // stream closed
            }
          }
          const sendEvent = (ev) => {
            write(`id: ${ev.seq}\nevent: mail\ndata: ${JSON.stringify(ev)}\n\n`)
          }

          write(`retry: 2500\n: connected seq=${hub.seq}\n\n`)
          if (sinceSeq > 0) {
            for (const ev of hub.replaySince(sinceSeq)) sendEvent(ev)
          }

          unsubscribe = hub.subscribe(sendEvent)
          heartbeat = setInterval(() => {
            write(`event: ping\ndata: ${JSON.stringify({ ts: Date.now(), seq: hub.seq })}\n\n`)
          }, 15_000)
          heartbeat.unref?.()

          request.signal?.addEventListener(
            'abort',
            () => {
              if (heartbeat) clearInterval(heartbeat)
              unsubscribe?.()
              try {
                controller.close()
              } catch {}
            },
            { once: true },
          )
        },
        cancel() {
          if (heartbeat) clearInterval(heartbeat)
          unsubscribe?.()
        },
      })

      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      })
    },
  })

  // 2. Unified JSON RPC endpoint (`/api/mail.rpc`)
  ctx.connection.fetch.register({
    path: '/api/mail.rpc',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const startedAt = Date.now()
      let op = ''
      try {
        const hub = await ensureHub({ activateWatchers: true })
        const body = await request.json()
        op = typeof body?.op === 'string' ? body.op : ''
        const origin = new URL(request.url).origin
        const result = await dispatchMailRpc(hub, op, body, origin)
        const durationMs = Date.now() - startedAt
        if (durationMs >= 3000 && op !== 'sync' && op !== 'accounts.test') {
          appendDiagnosticRecord(diagnosticsDir, {
            level: 'warn',
            source: 'mail.rpc.slow',
            message: `slow mail rpc op=${op || 'unknown'} durationMs=${durationMs}`,
            details: { op, durationMs },
          })
        }
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
      } catch (err) {
        const durationMs = Date.now() - startedAt
        appendDiagnosticRecord(diagnosticsDir, {
          level: 'error',
          source: 'mail.rpc',
          message: `op=${op || 'unknown'} failed (${durationMs}ms): ${safeFormatError(err, 1024).split('\n', 1)[0]}`,
          details: { op, durationMs },
          stack: safeExtractStack(err),
        })
        return Response.json(
          { error: err?.message || String(err) },
          { status: 400, headers: { 'Cache-Control': 'no-store' } },
        )
      }
    },
  })

  // 3. Authenticated attachment download / preview (`/api/mail.asset?id=<attId>&download=1`)
  ctx.connection.fetch.register({
    path: '/api/mail.asset',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const hub = await ensureHub()
        const url = new URL(request.url)
        const id = url.searchParams.get('id') || ''
        const download = url.searchParams.get('download') === '1'
        const att = hub.store.getAttachment(id)
        if (!att) return new Response('Attachment not found', { status: 404 })
        const content = await hub.store.readAttachmentContent(att)
        if (!content) return new Response('Attachment blob missing', { status: 404 })
        const safeName = basename(att.filename || 'attachment').replace(/["\r\n]/g, '_')
        const forceDownload = download || /html|svg|javascript|xml/i.test(att.mimeType || '')
        return new Response(content, {
          status: 200,
          headers: {
            'Content-Type': forceDownload ? 'application/octet-stream' : att.mimeType || 'application/octet-stream',
            'Content-Disposition': `${forceDownload ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(safeName)}`,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, max-age=300',
          },
        })
      } catch (err) {
        appendDiagnosticRecord(diagnosticsDir, {
          level: 'error',
          source: 'mail.asset',
          message: `mail asset failed: ${safeFormatError(err, 1024).split('\n', 1)[0]}`,
          stack: safeExtractStack(err),
        })
        return new Response(err?.message || 'Error', { status: 400 })
      }
    },
  })

  // 4. Draft attachment upload (`/api/mail.upload` — JSON base64 or multipart)
  ctx.connection.fetch.register({
    path: '/api/mail.upload',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const hub = await ensureHub()
        const ct = request.headers.get('content-type') || ''
        let filename = 'attachment'
        let mimeType = 'application/octet-stream'
        let contentBuf = null

        if (ct.includes('multipart/form-data')) {
          const form = await request.formData()
          const file = form.get('file')
          if (!file || typeof file.arrayBuffer !== 'function') throw new Error('缺少上传文件')
          filename = file.name || 'attachment'
          mimeType = file.type || 'application/octet-stream'
          contentBuf = Buffer.from(await file.arrayBuffer())
        } else {
          const body = await request.json()
          filename = String(body.filename || 'attachment')
          mimeType = String(body.mimeType || 'application/octet-stream')
          const b64 = String(body.dataBase64 || '').replace(/^data:[^;]+;base64,/, '')
          if (!b64) throw new Error('缺少文件内容')
          contentBuf = Buffer.from(b64, 'base64')
        }

        if (contentBuf.length > 25 * 1024 * 1024) {
          throw new Error('单个邮件附件不能超过 25 MB')
        }

        const saved = await hub.store.saveUploadFile({ filename, mimeType, content: contentBuf })
        return Response.json({ attachment: saved }, { headers: { 'Cache-Control': 'no-store' } })
      } catch (err) {
        return Response.json(
          { error: err?.message || String(err) },
          { status: 400, headers: { 'Cache-Control': 'no-store' } },
        )
      }
    },
  })

  // 5. OAuth 2.0 PKCE Callback (`/api/mail.oauth.callback`)
  ctx.connection.fetch.register({
    path: '/api/mail.oauth.callback',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const hub = await ensureHub({ activateWatchers: true })
      const url = new URL(request.url)
      try {
        const result = await hub.finishOAuthCallback({
          code: url.searchParams.get('code') || '',
          state: url.searchParams.get('state') || '',
          error: url.searchParams.get('error') || '',
          errorDescription: url.searchParams.get('error_description') || '',
        })
        const html = hubMod.renderOAuthCallbackHtml({
          ok: true,
          accountId: result.accountId,
          message: '已完成 OAuth 授权并安全保存令牌，您可以返回邮件工作台继续同步。',
        })
        return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      } catch (err) {
        const html = hubMod.renderOAuthCallbackHtml({
          ok: false,
          message: err?.message || String(err),
        })
        return new Response(html, { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }
    },
  })

  // 6. Agent Chat Native — System Prompt Context (`siling:mail`)
  ctx.systemPrompt.context({
    name: 'siling:mail',
    order: 127,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      const session = agent?.session
      if (!hubInstance || !session || !isMailSession(session.id)) return ''
      return hubInstance.buildPromptContext(session.id)
    },
  })

  // 7. Agent Chat Native — Safe Tool (`siling_mail`)
  const MAIL_ACTION_SPECS = Object.freeze([
    { name: 'context', mutating: false, description: '读取当前邮箱账号、未读计数与正在查看的邮件线程概览', params: '{}' },
    { name: 'accounts', mutating: false, description: '列出所有已连接邮箱账号与同步状态', params: '{}' },
    { name: 'search', mutating: false, description: '跨邮箱全文检索邮件（支持发件人/未读/星标/附件筛选）', params: '{ query?, from?, accountId?, folderRole?, unreadOnly?, starredOnly?, hasAttachments?, limit? }' },
    { name: 'summarize_inbox', mutating: false, description: '汇总各邮箱近期未读与重要邮件摘要', params: '{ accountId?, limit? }' },
    { name: 'read_thread', mutating: false, description: '分页读取整条往来邮件线程正文与附件清单', params: '{ threadId?, offset? }' },
    { name: 'read_message', mutating: false, description: '分页读取单封邮件全文', params: '{ messageId, offset? }' },
    { name: 'create_draft', mutating: true, humanGated: true, description: '起草新邮件/回复/转发草稿并在邮件工作台打开供人工审阅发送（永不自动发送）', params: '{ mode?: "new"|"reply"|"reply-all"|"forward", accountId?, replyToMessageId?, to?: [], cc?: [], subject?, bodyMarkdown, rationale? }' },
    { name: 'propose_triage', mutating: true, humanGated: true, description: '提交批量邮件已读/星标/归档/移至废纸篓/打标签整理提案供用户审阅确认', params: '{ summary, actions: [{ messageId, action: "mark_read"|"mark_unread"|"star"|"unstar"|"archive"|"trash"|"add_label", label?, reason? }] }' },
    { name: 'extract_to_note', mutating: true, humanGated: false, description: '将指定邮件线程要点直接新建转存为普通笔记或具身学习日志（仅用户明确要求时调用）', params: '{ threadId?, target?: "notes"|"journal", group?: "外部资料"|"专题笔记"|"每日日志", title?, summary?, body? }' },
    { name: 'propose_personal_task', mutating: true, humanGated: true, description: '将邮件中的 DDL/会议/承诺/待办提交为个人管家待确认提案卡片（需人工勾选确认）', params: '{ title, summary?, actions: [{ op: "add_item"|"add_subscription"|"add_goal", label?, reason?, payload: {} }] }' },
  ])

  async function runMailActionWithBridge(args, { sessionId = '' } = {}) {
    const hub = await ensureHub({ activateWatchers: true })
    const agentHub = ctx.get?.('agentHub') || ctx.agentHub
    if (args.action === 'propose_personal_task') {
      if (!agentHub?.executeWorkspaceAction) {
        throw new Error('个人管家跨工作区桥接暂不可用')
      }
      const actions = Array.isArray(args.personalActions)
        ? args.personalActions
        : Array.isArray(args.actions)
          ? args.actions
          : []
      if (!actions.length) throw new Error('propose_personal_task 需要至少一条待确认个人管理动作')
      const res = await agentHub.executeWorkspaceAction({
        workspace: 'personal',
        action: 'propose',
        args: {
          title: args.title || '来自邮件的事项与截止日期提案',
          summary: args.summary || '从邮件中提取，请核对时间与内容后确认',
          source: 'chat',
          actions,
        },
        sessionId,
      })
      return { ...res, status: '已推送至个人管家待确认' }
    }
    const result = await hub.executeAgentTool(args, { sessionId })
    if (['create_draft', 'propose_triage', 'extract_to_note'].includes(args.action)) {
      agentHub?.notifyWorkspaceUpdated?.({
        workspace: 'mail',
        module: 'mail',
        action: args.action,
        entityId: String(args.threadId || result?.draft?.id || result?.proposal?.id || ''),
      })
      if (args.action === 'extract_to_note') {
        agentHub?.notifyWorkspaceUpdated?.({
          workspace: 'library',
          module: args.target === 'journal' ? 'journal' : 'notes',
          action: 'mail.extract_to_note',
          entityId: String(result?.relativePath || ''),
        })
      }
    }
    return result
  }

  const str = { type: 'string' }
  ctx.tools.register({
    name: 'siling_mail',
    description:
      'Read mail context, list accounts, search mailboxes, read threads/messages with offset, summarize inbox. create_draft, propose_triage and propose_personal_task submit for user review; extract_to_note writes a new Markdown note directly and should only be called when explicitly requested by the user. No send or permanent delete.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'context',
            'accounts',
            'search',
            'summarize_inbox',
            'read_thread',
            'read_message',
            'create_draft',
            'propose_triage',
            'extract_to_note',
            'propose_personal_task',
          ],
        },
        accountId: str,
        folderRole: { type: 'string', enum: ['inbox', 'unread', 'starred', 'sent', 'archive', 'trash', 'junk', 'all'] },
        query: str,
        from: str,
        unreadOnly: { type: 'boolean' },
        starredOnly: { type: 'boolean' },
        hasAttachments: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 30 },
        offset: { type: 'integer', minimum: 0 },
        threadId: str,
        messageId: str,
        draftId: str,
        mode: { type: 'string', enum: ['new', 'reply', 'reply-all', 'forward'] },
        replyToMessageId: str,
        to: { type: 'array', items: str },
        cc: { type: 'array', items: str },
        subject: str,
        bodyMarkdown: str,
        body: str,
        rationale: str,
        summary: str,
        title: str,
        target: { type: 'string', enum: ['notes', 'journal'] },
        group: { type: 'string', enum: ['每日日志', '专题笔记', '外部资料'] },
        actions: {
          type: 'array',
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              messageId: str,
              action: {
                type: 'string',
                enum: ['mark_read', 'mark_unread', 'star', 'unstar', 'archive', 'trash', 'add_label'],
              },
              op: str,
              label: str,
              reason: str,
              payload: { type: 'object' },
            },
          },
        },
        personalActions: {
          type: 'array',
          maxItems: 30,
          items: {
            type: 'object',
            required: ['op', 'payload'],
            properties: {
              op: { type: 'string', enum: ['add_item', 'add_subscription', 'add_goal'] },
              label: str,
              reason: str,
              payload: { type: 'object' },
            },
          },
        },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      const sessionId = exec?.agent?.session?.id || ''
      const result = await runMailActionWithBridge(args, { sessionId })
      return JSON.stringify(result)
    },
  })

  // Register cross-runtime WorkspaceAdapter with AgentHub when available
  // so Codex / Antigravity sessions opened inside Mail Workspace receive
  // fenced mail context and can create drafts / triage proposals via MCP / bridge CLI.
  ctx.inject?.(['agentHub'], (hubCtx) => {
    const dispose = hubCtx.agentHub.registerWorkspaceAdapter('mail', {
      actions: MAIL_ACTION_SPECS.map((s) => s.name),
      actionSpecs: MAIL_ACTION_SPECS,
      async getContext({ module = '', sessionId, entityId, extra = {} }) {
        const hub = await ensureHub({ activateWatchers: true })
        const compact = Boolean(extra?.promptCompact)
        const includeThreadBody = module !== 'mail-global'
        const ctxText = await hub.buildPromptContext(sessionId || 'siling-mail-global-shared', entityId || '', {
          includeGuide: false,
          compact,
          includeThreadBody,
        })
        return {
          promptGuide:
            '管理用户邮件并明确区分事实、推断与待确认事项；回复用 create_draft、批量整理用 propose_triage、同步 DDL/待办至个人管家用 propose_personal_task（均需人工审阅）；仅在用户明确要求转存时调用 extract_to_note。',
          summaryText: ctxText || '',
          availableActions: MAIL_ACTION_SPECS,
        }
      },
      async executeAction({ action, args = {}, sessionId }) {
        return runMailActionWithBridge({ ...args, action }, { sessionId: sessionId || '' })
      },
    })
    hubCtx.effect?.(() => dispose)
  })
}

async function dispatchMailRpc(hub, op, body, origin) {
  switch (op) {
    case 'bootstrap':
      return await hub.bootstrap()
    case 'badge':
      return hub.getBadgeSummary()
    case 'focus':
      return hub.requestFocus({ threadId: body.threadId || '' })
    case 'presets.suggest':
      return { suggestion: hub.suggestPreset(body.email) }
    case 'account.save':
      return await hub.saveAccount(body.account || body)
    case 'account.delete':
      return await hub.deleteAccount(body.accountId)
    case 'account.test':
      return await hub.testAccount(body.account || body)
    case 'account.oauth.start':
      return await hub.startOAuth({
        accountId: body.accountId,
        authType: body.authType,
        email: body.email,
        clientId: body.clientId,
        clientSecret: body.clientSecret,
        origin,
      })
    case 'sync.account':
      return await hub.syncAccount(body.accountId, { reason: 'manual', limitPerFolder: body.limitPerFolder })
    case 'sync.all':
      return await hub.syncAll({ reason: 'manual' })
    case 'account.reconnect':
      return await hub.reconnectAccount(body.accountId, { sync: body.sync !== false })
    case 'keepalive.status':
      return hub.getKeepAliveStatus()
    case 'keepalive.wake':
      return await hub.wakeAllAccounts({
        reason: String(body.reason || 'client-wake'),
        forceReconnect: Boolean(body.forceReconnect),
      })
    case 'threads.list':
      return hub.listThreads(body)
    case 'thread.get':
      return {
        thread: await hub.getThread(body.threadId, {
          allowRemoteImages: Boolean(body.allowRemoteImages),
          markRead: Boolean(body.markRead),
        }),
      }
    case 'thread.markRead':
      return await hub.markThreadRead({
        threadId: body.threadId || '',
        messageId: body.messageId || '',
        waitForRemote: Boolean(body.waitForRemote),
      })
    case 'messages.flags':
      return await hub.setMessagesFlags(body.messageIds, {
        isRead: body.isRead,
        isStarred: body.isStarred,
        addLabel: body.addLabel,
        removeLabel: body.removeLabel,
        ...(body.waitForRemote !== undefined ? { waitForRemote: Boolean(body.waitForRemote) } : {}),
      })
    case 'messages.move':
      return await hub.moveMessages(body.messageIds, {
        targetRole: body.targetRole,
        targetFolderId: body.targetFolderId,
      })
    case 'drafts.list':
      return { drafts: hub.store.listDrafts({ status: body.status || 'draft', accountId: body.accountId || '' }) }
    case 'draft.save':
      return hub.saveDraft(body.draft || body)
    case 'draft.delete':
      return hub.deleteDraft(body.draftId)
    case 'draft.send':
      return await hub.sendDraft(body.draftId, { humanConfirmed: body.humanConfirmed === true })
    case 'triage.apply':
      return await hub.applyTriageProposal(body.proposalId, {
        selectedIndices: body.selectedIndices,
        humanConfirmed: body.humanConfirmed === true,
      })
    case 'triage.dismiss':
      return hub.dismissTriageProposal(body.proposalId)
    case 'thread.exportNote':
      return await hub.exportThreadToNote({
        threadId: body.threadId,
        target: body.target,
        group: body.group,
        title: body.title,
        summary: body.summary,
        extraMarkdown: body.extraMarkdown,
      })
    case 'contacts.search':
      return { contacts: hub.store.searchContacts(body.query || '', body.limit || 15) }
    case 'chat.context':
      return { context: hub.setChatContext(body.sessionId, body.context || body) }
    case 'ingest.demo':
      if (process.env.MAIL_ENABLE_TEST_INGEST !== '1') {
        throw new Error('仅测试模式支持本地样本导入')
      }
      return await hub.ingestRawMessage(body)
    default:
      throw new Error(`未知邮件操作：${op || '(empty)'}`)
  }
}
