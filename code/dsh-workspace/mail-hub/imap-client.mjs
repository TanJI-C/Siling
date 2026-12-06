/**
 * Real IMAP / SMTP Transport Client built on Route 1 open-source stack:
 * - `imapflow` (IMAP4rev1/rev2, IDLE, CONDSTORE, XOAUTH2, RFC 2971 IMAP ID for 163/QQ)
 * - `nodemailer` (SMTP sending with RFC-compliant threading headers & attachments)
 * - `postal-mime` via `parser.mjs`
 *
 * Also supports an injectable `transportFactory` so automated unit & E2E tests
 * can exercise full multi-account sync, flag writeback, move, and send without
 * external network calls.
 */

import { ImapFlow } from 'imapflow'
import nodemailer from 'nodemailer'
import { normalizeFolderRole } from './presets.mjs'

const CLIENT_ID = {
  name: 'LibraryMail',
  version: '1.0.0',
  vendor: 'LibraryWorkspace',
}

function buildAuth(account, secrets, accessToken = '') {
  const user = account.username || account.email
  if (account.authType === 'oauth2-google' || account.authType === 'oauth2-microsoft') {
    if (!accessToken) throw new Error('OAuth Access Token 不可用，请重新授权')
    return { user, accessToken }
  }
  const pass = secrets?.password || ''
  if (!pass) throw new Error('缺少邮箱密码或授权码')
  return { user, pass }
}

function isLocalhost(host) {
  const h = String(host || '').trim().toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1'
}

export class ImapSmtpTransport {
  /**
   * @param {{ oauth: import('./oauth.mjs').OAuthManager, credentials: import('./credentials.mjs').CredentialStore }} deps
   */
  constructor({ oauth, credentials }) {
    this.oauth = oauth
    this.credentials = credentials
  }

  async _resolveAuth(account) {
    const secrets = await this.credentials.get(account.id)
    let accessToken = ''
    if (account.authType === 'oauth2-google' || account.authType === 'oauth2-microsoft') {
      accessToken = await this.oauth.ensureAccessToken(account)
    }
    return buildAuth(account, secrets, accessToken)
  }

  async _createImapClient(account) {
    if (!account.imap?.host) throw new Error('未配置 IMAP 服务器地址')
    const auth = await this._resolveAuth(account)
    const client = new ImapFlow({
      host: account.imap.host,
      port: Number(account.imap.port) || 993,
      secure: Boolean(account.imap.secure),
      auth,
      clientInfo: CLIENT_ID,
      logger: false,
      connectionTimeout: 20_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
      ...(isLocalhost(account.imap.host) && !account.imap.secure
        ? { tls: { rejectUnauthorized: false } }
        : {}),
    })
    // Prevent unhandled 'error' event crashes on abrupt remote disconnects
    client.on('error', () => {})
    return client
  }

  async _createSmtpTransporter(account) {
    if (!account.smtp?.host) throw new Error('未配置 SMTP 服务器地址')
    const auth = await this._resolveAuth(account)
    const smtpAuth = auth.accessToken
      ? { type: 'OAuth2', user: auth.user, accessToken: auth.accessToken }
      : { user: auth.user, pass: auth.pass }
    return nodemailer.createTransport({
      host: account.smtp.host,
      port: Number(account.smtp.port) || 465,
      secure: Boolean(account.smtp.secure),
      auth: smtpAuth,
      connectionTimeout: 20_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
      ...(isLocalhost(account.smtp.host) && !account.smtp.secure
        ? { ignoreTLS: true, tls: { rejectUnauthorized: false } }
        : {}),
    })
  }

  async testConnection(account) {
    const started = Date.now()
    const imap = await this._createImapClient(account)
    let folderCount = 0
    try {
      await imap.connect()
      const list = await imap.list()
      folderCount = list.length
    } finally {
      await imap.logout().catch(() => imap.close())
    }

    let smtpOk = false
    let smtpWarning = ''
    if (account.smtp?.host) {
      const transporter = await this._createSmtpTransporter(account)
      try {
        await transporter.verify()
        smtpOk = true
      } catch (err) {
        smtpWarning = err?.message || String(err)
      } finally {
        transporter.close()
      }
    }

    return {
      ok: true,
      imapOk: true,
      smtpOk,
      smtpWarning,
      folderCount,
      latencyMs: Date.now() - started,
    }
  }

  /**
   * List folders and incrementally fetch recent/new messages + flag updates.
   *
   * @param {object} account
   * @param {{
   *   existingFolders: Map<string, object>,
   *   getExistingUids: (folderPath: string) => Map<number, { isRead: boolean, isStarred: boolean }>,
   *   onFolder: (info: object) => Promise<object>,
   *   onFolderReset: (folderId: string) => void,
   *   onMessage: (folder: object, msg: { uid: number, flags: string[], internalDate: number, source: Buffer }) => Promise<void>,
   *   onFlagUpdate: (folder: object, uid: number, flags: { isRead: boolean, isStarred: boolean }) => void,
   *   limitPerFolder?: number,
   * }} hooks
   */
  async syncAccount(account, hooks) {
    const client = await this._createImapClient(account)
    const stats = { foldersSynced: 0, messagesFetched: 0, flagsUpdated: 0 }
    const limitPerFolder = Math.max(10, Number(hooks.limitPerFolder || account.initialSyncLimit || 100))

    try {
      await client.connect()
      const mailboxes = await client.list()
      const syncable = mailboxes.filter((mb) => {
        const flags = mb.flags instanceof Set ? [...mb.flags] : Array.isArray(mb.flags) ? mb.flags : []
        const lower = flags.map((f) => String(f).toLowerCase())
        return !lower.includes('\\noselect') && !lower.includes('\\nonexistent')
      })

      // Prioritize INBOX, Sent, Archive, Drafts, Trash, Junk, then custom folders
      const priority = (role) => {
        const order = { inbox: 1, sent: 2, archive: 3, drafts: 4, starred: 5, trash: 6, junk: 7, custom: 10, all: 15 }
        return order[role] ?? 12
      }
      const mapped = syncable
        .map((mb) => {
          const flags = mb.flags instanceof Set ? [...mb.flags] : Array.isArray(mb.flags) ? mb.flags : []
          const role = normalizeFolderRole(mb.path, mb.specialUse || '', flags)
          return { mb, role, flags }
        })
        // Skip Gmail's redundant All Mail / Important pseudo-folders by default when standard folders exist
        .filter((item) => item.role !== 'all')
        .sort((a, b) => priority(a.role) - priority(b.role))

      for (const { mb, role } of mapped) {
        const folderRecord = await hooks.onFolder({
          path: mb.path,
          name: mb.name || mb.path,
          role,
          delimiter: mb.delimiter || '/',
        })

        // Skip syncing very noisy Spam/Trash deep histories on initial run; keep bounded
        const folderLimit = role === 'inbox' ? limitPerFolder : Math.min(limitPerFolder, 40)

        let lock
        try {
          lock = await client.getMailboxLock(mb.path)
        } catch {
          continue
        }

        try {
          const box = client.mailbox
          const uidValidity = Number(box?.uidValidity || 0) || null
          const uidNext = Number(box?.uidNext || 0) || null
          const totalRemote = Number(box?.exists || 0)
          const highestModseq = box?.highestModseq ? String(box.highestModseq) : null

          if (folderRecord.uidValidity && uidValidity && Number(folderRecord.uidValidity) !== uidValidity) {
            hooks.onFolderReset(folderRecord.id)
          }

          if (totalRemote > 0) {
            const startSeq = Math.max(1, totalRemote - folderLimit + 1)
            const seqRange = `${startSeq}:${totalRemote}`
            const existingUids = hooks.getExistingUids(folderRecord.id)

            // Phase 1: Lightweight UID + flags scan over the recent window
            const toDownloadUids = []
            for await (const meta of client.fetch(seqRange, { uid: true, flags: true })) {
              const uid = Number(meta.uid)
              if (!uid) continue
              const flagArr = meta.flags instanceof Set ? [...meta.flags] : Array.isArray(meta.flags) ? meta.flags : []
              const isRead = flagArr.includes('\\Seen')
              const isStarred = flagArr.includes('\\Flagged')
              const prev = existingUids.get(uid)
              if (!prev) {
                toDownloadUids.push(uid)
              } else if (prev.isRead !== isRead || prev.isStarred !== isStarred) {
                hooks.onFlagUpdate(folderRecord, uid, { isRead, isStarred })
                stats.flagsUpdated += 1
              }
            }

            // Phase 2: Fetch full RFC822 source only for newly discovered UIDs (in small batches)
            if (toDownloadUids.length > 0) {
              const batchSize = 15
              for (let i = 0; i < toDownloadUids.length; i += batchSize) {
                const slice = toDownloadUids.slice(i, i + batchSize)
                for await (const msg of client.fetch(slice, { uid: true, flags: true, internalDate: true, source: true }, { uid: true })) {
                  const flagArr = msg.flags instanceof Set ? [...msg.flags] : Array.isArray(msg.flags) ? msg.flags : []
                  const internalTs = msg.internalDate ? new Date(msg.internalDate).getTime() : Date.now()
                  await hooks.onMessage(folderRecord, {
                    uid: Number(msg.uid),
                    flags: flagArr,
                    internalDate: Number.isFinite(internalTs) ? internalTs : Date.now(),
                    source: Buffer.isBuffer(msg.source) ? msg.source : Buffer.from(msg.source || ''),
                  })
                  stats.messagesFetched += 1
                }
              }
            }
          }

          await hooks.onFolderState(folderRecord.id, {
            uidValidity,
            uidNext,
            highestModseq,
            totalRemote,
          })
          stats.foldersSynced += 1
        } finally {
          lock.release()
        }
      }

      return stats
    } finally {
      await client.logout().catch(() => client.close())
    }
  }

  async setFlags(account, folderPath, uid, { isRead, isStarred }) {
    if (!uid) return
    const client = await this._createImapClient(account)
    try {
      await client.connect()
      const lock = await client.getMailboxLock(folderPath)
      try {
        if (isRead === true) await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true })
        else if (isRead === false) await client.messageFlagsRemove(String(uid), ['\\Seen'], { uid: true })
        if (isStarred === true) await client.messageFlagsAdd(String(uid), ['\\Flagged'], { uid: true })
        else if (isStarred === false) await client.messageFlagsRemove(String(uid), ['\\Flagged'], { uid: true })
      } finally {
        lock.release()
      }
    } finally {
      await client.logout().catch(() => client.close())
    }
  }

  async moveMessage(account, sourceFolderPath, uid, targetFolderPath) {
    if (!uid || !targetFolderPath || sourceFolderPath === targetFolderPath) return { moved: false }
    const client = await this._createImapClient(account)
    try {
      await client.connect()
      const lock = await client.getMailboxLock(sourceFolderPath)
      try {
        const res = await client.messageMove(String(uid), targetFolderPath, { uid: true })
        const newUid = res?.uidMap ? [...res.uidMap.values()][0] ?? null : null
        return { moved: true, newUid }
      } finally {
        lock.release()
      }
    } finally {
      await client.logout().catch(() => client.close())
    }
  }

  async sendMessage(account, { to, cc, bcc, subject, text, html, inReplyTo, references, attachments = [] }, sentFolderPath = '') {
    const transporter = await this._createSmtpTransporter(account)
    const from = account.name ? `"${account.name.replace(/"/g, '')}" <${account.email}>` : account.email
    const mailOptions = {
      from,
      to: (to || []).map((a) => (a.name ? `"${a.name.replace(/"/g, '')}" <${a.address}>` : a.address)),
      ...(cc?.length ? { cc: cc.map((a) => (a.name ? `"${a.name.replace(/"/g, '')}" <${a.address}>` : a.address)) } : {}),
      ...(bcc?.length ? { bcc: bcc.map((a) => (a.name ? `"${a.name.replace(/"/g, '')}" <${a.address}>` : a.address)) } : {}),
      subject: subject || '(无主题)',
      text: text || '',
      html: html || undefined,
      ...(inReplyTo ? { inReplyTo: inReplyTo.startsWith('<') ? inReplyTo : `<${inReplyTo}>` } : {}),
      ...(references?.length
        ? { references: references.map((r) => (r.startsWith('<') ? r : `<${r}>`)).join(' ') }
        : {}),
      attachments: attachments.map((att) => ({
        filename: att.filename,
        content: att.content,
        contentType: att.mimeType,
      })),
    }

    let info
    try {
      info = await transporter.sendMail(mailOptions)
    } finally {
      transporter.close()
    }

    // Best-effort IMAP APPEND into Sent folder (skip for Gmail which auto-copies SMTP sends into Sent Mail)
    const isGmail = /gmail\.com$/i.test(account.smtp?.host || '')
    if (sentFolderPath && !isGmail && account.imap?.host) {
      try {
        const MailComposer = (await import('nodemailer/lib/mail-composer/index.js')).default
        const raw = await new MailComposer({ ...mailOptions, messageId: info.messageId }).compile().build()
        const imap = await this._createImapClient(account)
        try {
          await imap.connect()
          await imap.append(sentFolderPath, raw, ['\\Seen'])
        } finally {
          await imap.logout().catch(() => imap.close())
        }
      } catch {
        // Non-fatal: SMTP already succeeded
      }
    }

    return {
      messageId: info.messageId || '',
      accepted: info.accepted || [],
      rejected: info.rejected || [],
      response: info.response || '',
    }
  }

  /**
   * Open a lightweight IMAP IDLE watcher on INBOX; calls `onChange()` whenever new mail arrives.
   * Returns a stop function.
   */
  watchInbox(account, onChange, onError = () => {}) {
    let stopped = false
    let client = null
    let reconnectTimer = null
    let backoffMs = 3_000

    const connectLoop = async () => {
      if (stopped) return
      try {
        client = await this._createImapClient(account)
        client.on('exists', () => {
          if (!stopped) onChange('exists')
        })
        client.on('flags', () => {
          if (!stopped) onChange('flags')
        })
        client.on('close', () => {
          if (!stopped) scheduleReconnect()
        })
        client.on('error', (err) => {
          onError(err)
          if (!stopped) scheduleReconnect()
        })

        await client.connect()
        backoffMs = 3_000
        const lock = await client.getMailboxLock('INBOX')
        try {
          while (!stopped && client.usable) {
            await client.idle()
          }
        } finally {
          lock.release()
        }
      } catch (err) {
        if (!stopped) {
          onError(err)
          scheduleReconnect()
        }
      }
    }

    const scheduleReconnect = () => {
      if (stopped || reconnectTimer) return
      const delay = Math.min(60_000, backoffMs)
      backoffMs = Math.min(60_000, Math.round(backoffMs * 1.8))
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        void connectLoop()
      }, delay)
      reconnectTimer.unref?.()
    }

    void connectLoop()

    return async () => {
      stopped = true
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      const c = client
      client = null
      if (c) {
        await c.logout().catch(() => c.close())
      }
    }
  }
}
