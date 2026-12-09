/**
 * Local-First Multi-Account SQLite + FTS5 Mail Store.
 *
 * Uses Node.js built-in `node:sqlite` (`DatabaseSync`) with WAL mode,
 * FTS5 full-text search + CJK substring matching, RFC 5256 thread grouping,
 * disk-backed `.eml` & attachment storage, drafts, triage proposals,
 * and automatic contact extraction from synced messages.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isReplySubject, normalizeMessageId, normalizeSubject } from './parser.mjs'

function nowMs() {
  return Date.now()
}

function sha16(text) {
  return createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16)
}

function safeFileSegment(raw, fallback = 'file') {
  const clean = String(raw || '')
    .replace(/[\r\n/\\:*?"<>|\x00-\x1f\x7f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
  return clean && !clean.startsWith('.') ? clean : fallback
}

function parseJson(str, fallback) {
  if (!str) return fallback
  try {
    return JSON.parse(str)
  } catch {
    return fallback
  }
}

const MESSAGE_META_COLUMNS = `
  id, account_id, folder_id, folder_role, uid,
  message_id, thread_id, in_reply_to, references_json,
  subject, subject_norm, from_name, from_address,
  to_json, cc_json, bcc_json, reply_to_json,
  sent_at, received_at, snippet,
  blocked_remote_images, eml_path, size_bytes,
  is_read, is_starred, is_draft,
  has_attachments, attachment_names, labels_json, flags_json,
  created_at, updated_at
`

const MESSAGE_BODY_NO_RAW_COLUMNS = `
  ${MESSAGE_META_COLUMNS},
  plain_text, clean_markdown, html_safe,
  CASE WHEN html_safe = '' THEN raw_html ELSE '' END AS raw_html
`

export class MailStore {
  /**
   * @param {{ dataDir: string }} options
   */
  constructor({ dataDir }) {
    this.dataDir = resolve(dataDir)
    this.dbPath = join(this.dataDir, 'mail.sqlite')
    this.blobsDir = join(this.dataDir, 'blobs')
    this.attachmentsDir = join(this.dataDir, 'attachments')
    this.uploadsDir = join(this.dataDir, 'uploads')
    this.db = null
  }

  async init() {
    await Promise.all([
      mkdir(this.dataDir, { recursive: true }),
      mkdir(this.blobsDir, { recursive: true }),
      mkdir(this.attachmentsDir, { recursive: true }),
      mkdir(this.uploadsDir, { recursive: true }),
    ])
    this.db = new DatabaseSync(this.dbPath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA cache_size = -1024;
      PRAGMA mmap_size = 0;

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        preset_id TEXT NOT NULL DEFAULT 'custom',
        color TEXT NOT NULL DEFAULT '#2563eb',
        auth_type TEXT NOT NULL DEFAULT 'password',
        imap_host TEXT NOT NULL DEFAULT '',
        imap_port INTEGER NOT NULL DEFAULT 993,
        imap_secure INTEGER NOT NULL DEFAULT 1,
        smtp_host TEXT NOT NULL DEFAULT '',
        smtp_port INTEGER NOT NULL DEFAULT 465,
        smtp_secure INTEGER NOT NULL DEFAULT 1,
        username TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        sync_interval_sec INTEGER NOT NULL DEFAULT 180,
        initial_sync_limit INTEGER NOT NULL DEFAULT 100,
        last_sync_at INTEGER,
        last_sync_status TEXT NOT NULL DEFAULT 'idle',
        last_error TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'custom',
        delimiter TEXT NOT NULL DEFAULT '/',
        uid_validity INTEGER,
        uid_next INTEGER,
        highest_modseq TEXT,
        total_remote INTEGER NOT NULL DEFAULT 0,
        last_sync_at INTEGER,
        UNIQUE(account_id, path)
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        folder_id TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
        folder_role TEXT NOT NULL DEFAULT 'inbox',
        uid INTEGER NOT NULL DEFAULT 0,
        message_id TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL,
        in_reply_to TEXT NOT NULL DEFAULT '',
        references_json TEXT NOT NULL DEFAULT '[]',
        subject TEXT NOT NULL DEFAULT '(无主题)',
        subject_norm TEXT NOT NULL DEFAULT '',
        from_name TEXT NOT NULL DEFAULT '',
        from_address TEXT NOT NULL DEFAULT '',
        to_json TEXT NOT NULL DEFAULT '[]',
        cc_json TEXT NOT NULL DEFAULT '[]',
        bcc_json TEXT NOT NULL DEFAULT '[]',
        reply_to_json TEXT NOT NULL DEFAULT '[]',
        sent_at INTEGER NOT NULL DEFAULT 0,
        received_at INTEGER NOT NULL DEFAULT 0,
        snippet TEXT NOT NULL DEFAULT '',
        plain_text TEXT NOT NULL DEFAULT '',
        clean_markdown TEXT NOT NULL DEFAULT '',
        raw_html TEXT NOT NULL DEFAULT '',
        html_safe TEXT NOT NULL DEFAULT '',
        blocked_remote_images INTEGER NOT NULL DEFAULT 0,
        eml_path TEXT NOT NULL DEFAULT '',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        is_read INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        is_draft INTEGER NOT NULL DEFAULT 0,
        has_attachments INTEGER NOT NULL DEFAULT 0,
        attachment_names TEXT NOT NULL DEFAULT '',
        labels_json TEXT NOT NULL DEFAULT '[]',
        flags_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(account_id, folder_id, uid)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_account_folder_date ON messages(account_id, folder_id, sent_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_role_date ON messages(folder_role, sent_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, sent_at ASC);
      CREATE INDEX IF NOT EXISTS idx_messages_message_id ON messages(message_id);
      CREATE INDEX IF NOT EXISTS idx_messages_subject_norm ON messages(account_id, subject_norm, sent_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_unread ON messages(is_read, folder_role);
      CREATE INDEX IF NOT EXISTS idx_messages_starred ON messages(is_starred, sent_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        message_pk UNINDEXED,
        subject,
        from_text,
        to_text,
        body_text,
        attachment_names,
        tokenize='unicode61'
      );

      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        message_pk TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL DEFAULT 0,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        content_id TEXT NOT NULL DEFAULT '',
        is_inline INTEGER NOT NULL DEFAULT 0,
        storage_path TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_attachments_msg ON attachments(message_pk);

      CREATE TABLE IF NOT EXISTS drafts (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'new',
        reply_to_message_pk TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL DEFAULT '',
        in_reply_to TEXT NOT NULL DEFAULT '',
        references_json TEXT NOT NULL DEFAULT '[]',
        to_json TEXT NOT NULL DEFAULT '[]',
        cc_json TEXT NOT NULL DEFAULT '[]',
        bcc_json TEXT NOT NULL DEFAULT '[]',
        subject TEXT NOT NULL DEFAULT '',
        body_markdown TEXT NOT NULL DEFAULT '',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        origin TEXT NOT NULL DEFAULT 'user',
        ai_rationale TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'draft',
        sent_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_drafts_status_updated ON drafts(status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS triage_proposals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        actions_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS contacts (
        address TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        last_seen_at INTEGER NOT NULL DEFAULT 0,
        interaction_count INTEGER NOT NULL DEFAULT 1
      );
    `)
  }

  close() {
    if (this.db) {
      this.db.close()
      this.db = null
    }
  }

  // ────────────────────────── Accounts ──────────────────────────

  _mapAccount(row) {
    if (!row) return null
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      presetId: row.preset_id,
      color: row.color,
      authType: row.auth_type,
      imap: {
        host: row.imap_host,
        port: row.imap_port,
        secure: Boolean(row.imap_secure),
      },
      smtp: {
        host: row.smtp_host,
        port: row.smtp_port,
        secure: Boolean(row.smtp_secure),
      },
      username: row.username,
      enabled: Boolean(row.enabled),
      syncIntervalSec: row.sync_interval_sec,
      initialSyncLimit: row.initial_sync_limit,
      lastSyncAt: row.last_sync_at || null,
      lastSyncStatus: row.last_sync_status || 'idle',
      lastError: row.last_error || '',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  listAccounts() {
    const rows = this.db.prepare('SELECT * FROM accounts ORDER BY created_at ASC').all()
    return rows.map((r) => this._mapAccount(r))
  }

  getAccount(id) {
    const row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(String(id || ''))
    return this._mapAccount(row)
  }

  upsertAccount(input) {
    const now = nowMs()
    const id = input.id || `acc_${randomUUID().slice(0, 12)}`
    const existing = this.getAccount(id)
    const email = String(input.email ?? existing?.email ?? '').trim().toLowerCase()
    if (!email || !email.includes('@')) throw new Error('请输入有效的邮箱地址')
    const name = String(input.name ?? existing?.name ?? email.split('@')[0]).trim() || email
    const presetId = String(input.presetId ?? existing?.presetId ?? 'custom').trim()
    const color = String(input.color ?? existing?.color ?? '#2563eb').trim()
    const authType = String(input.authType ?? existing?.authType ?? 'password').trim()
    const imapHost = String(input.imap?.host ?? existing?.imap?.host ?? '').trim()
    const imapPort = Number(input.imap?.port ?? existing?.imap?.port ?? 993) || 993
    const imapSecure = input.imap?.secure !== undefined ? (input.imap.secure ? 1 : 0) : existing ? (existing.imap.secure ? 1 : 0) : 1
    const smtpHost = String(input.smtp?.host ?? existing?.smtp?.host ?? '').trim()
    const smtpPort = Number(input.smtp?.port ?? existing?.smtp?.port ?? 465) || 465
    const smtpSecure = input.smtp?.secure !== undefined ? (input.smtp.secure ? 1 : 0) : existing ? (existing.smtp.secure ? 1 : 0) : 1
    const username = String(input.username ?? existing?.username ?? email).trim() || email
    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing ? (existing.enabled ? 1 : 0) : 1
    const syncIntervalSec = Math.max(30, Number(input.syncIntervalSec ?? existing?.syncIntervalSec ?? 180) || 180)
    const initialSyncLimit = Math.min(1000, Math.max(10, Number(input.initialSyncLimit ?? existing?.initialSyncLimit ?? 100) || 100))

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO accounts (
            id, name, email, preset_id, color, auth_type,
            imap_host, imap_port, imap_secure,
            smtp_host, smtp_port, smtp_secure,
            username, enabled, sync_interval_sec, initial_sync_limit,
            last_sync_at, last_sync_status, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'idle', '', ?, ?)`,
        )
        .run(
          id,
          name,
          email,
          presetId,
          color,
          authType,
          imapHost,
          imapPort,
          imapSecure,
          smtpHost,
          smtpPort,
          smtpSecure,
          username,
          enabled,
          syncIntervalSec,
          initialSyncLimit,
          now,
          now,
        )
    } else {
      this.db
        .prepare(
          `UPDATE accounts SET
            name = ?, email = ?, preset_id = ?, color = ?, auth_type = ?,
            imap_host = ?, imap_port = ?, imap_secure = ?,
            smtp_host = ?, smtp_port = ?, smtp_secure = ?,
            username = ?, enabled = ?, sync_interval_sec = ?, initial_sync_limit = ?,
            updated_at = ?
          WHERE id = ?`,
        )
        .run(
          name,
          email,
          presetId,
          color,
          authType,
          imapHost,
          imapPort,
          imapSecure,
          smtpHost,
          smtpPort,
          smtpSecure,
          username,
          enabled,
          syncIntervalSec,
          initialSyncLimit,
          now,
          id,
        )
    }
    return this.getAccount(id)
  }

  updateAccountSyncStatus(accountId, { status, error = '', lastSyncAt } = {}) {
    const now = nowMs()
    const current = this.getAccount(accountId)
    if (!current) return null
    this.db
      .prepare(
        `UPDATE accounts SET
          last_sync_status = ?,
          last_error = ?,
          last_sync_at = COALESCE(?, last_sync_at),
          updated_at = ?
        WHERE id = ?`,
      )
      .run(status ?? current.lastSyncStatus, String(error || ''), lastSyncAt ?? null, now, accountId)
    return this.getAccount(accountId)
  }

  async deleteAccount(accountId) {
    const msgIds = this.db.prepare('SELECT id FROM messages WHERE account_id = ?').all(accountId).map((r) => r.id)
    if (msgIds.length) {
      const delFts = this.db.prepare('DELETE FROM messages_fts WHERE message_pk = ?')
      for (const id of msgIds) delFts.run(id)
    }
    this.db.prepare('DELETE FROM drafts WHERE account_id = ?').run(accountId)
    this.db.prepare('DELETE FROM accounts WHERE id = ?').run(accountId)
    await Promise.all([
      rm(join(this.blobsDir, accountId), { recursive: true, force: true }).catch(() => {}),
      rm(join(this.attachmentsDir, accountId), { recursive: true, force: true }).catch(() => {}),
    ])
  }

  // ────────────────────────── Folders ──────────────────────────

  _mapFolder(row) {
    if (!row) return null
    return {
      id: row.id,
      accountId: row.account_id,
      path: row.path,
      name: row.name,
      role: row.role,
      delimiter: row.delimiter,
      uidValidity: row.uid_validity ?? null,
      uidNext: row.uid_next ?? null,
      highestModseq: row.highest_modseq ?? null,
      totalRemote: row.total_remote || 0,
      lastSyncAt: row.last_sync_at || null,
      unreadCount: Number(row.unread_count || 0),
      totalCount: Number(row.total_count || 0),
    }
  }

  upsertFolder(accountId, { path, name, role = 'custom', delimiter = '/', uidValidity, uidNext, highestModseq, totalRemote }) {
    const id = `fld_${sha16(`${accountId}::${path}`)}`
    const existing = this.db.prepare('SELECT * FROM folders WHERE id = ?').get(id)
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO folders (id, account_id, path, name, role, delimiter, uid_validity, uid_next, highest_modseq, total_remote, last_sync_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          accountId,
          path,
          name || path,
          role,
          delimiter || '/',
          uidValidity ?? null,
          uidNext ?? null,
          highestModseq ?? null,
          totalRemote ?? 0,
          null,
        )
    } else {
      this.db
        .prepare(
          `UPDATE folders SET
            name = ?, role = ?, delimiter = ?,
            uid_validity = COALESCE(?, uid_validity),
            uid_next = COALESCE(?, uid_next),
            highest_modseq = COALESCE(?, highest_modseq),
            total_remote = COALESCE(?, total_remote)
           WHERE id = ?`,
        )
        .run(
          name || existing.name,
          role || existing.role,
          delimiter || existing.delimiter,
          uidValidity ?? null,
          uidNext ?? null,
          highestModseq ?? null,
          totalRemote ?? null,
          id,
        )
    }
    return this.getFolder(id)
  }

  updateFolderSyncState(folderId, { uidValidity, uidNext, highestModseq, totalRemote, lastSyncAt = nowMs() }) {
    this.db
      .prepare(
        `UPDATE folders SET
          uid_validity = COALESCE(?, uid_validity),
          uid_next = COALESCE(?, uid_next),
          highest_modseq = COALESCE(?, highest_modseq),
          total_remote = COALESCE(?, total_remote),
          last_sync_at = ?
         WHERE id = ?`,
      )
      .run(uidValidity ?? null, uidNext ?? null, highestModseq ?? null, totalRemote ?? null, lastSyncAt, folderId)
  }

  resetFolderMessages(folderId) {
    const ids = this.db.prepare('SELECT id FROM messages WHERE folder_id = ?').all(folderId).map((r) => r.id)
    const delFts = this.db.prepare('DELETE FROM messages_fts WHERE message_pk = ?')
    for (const id of ids) delFts.run(id)
    this.db.prepare('DELETE FROM messages WHERE folder_id = ?').run(folderId)
  }

  getFolder(folderId) {
    const row = this.db
      .prepare(
        `SELECT f.*,
          (SELECT COUNT(*) FROM messages m WHERE m.account_id = f.account_id AND m.folder_id = f.id) AS total_count,
          (SELECT COUNT(*) FROM messages m WHERE m.account_id = f.account_id AND m.folder_id = f.id AND m.is_read = 0) AS unread_count
         FROM folders f WHERE f.id = ?`,
      )
      .get(folderId)
    return this._mapFolder(row)
  }

  findFolderByRole(accountId, role) {
    const row = this.db
      .prepare('SELECT * FROM folders WHERE account_id = ? AND role = ? ORDER BY path ASC LIMIT 1')
      .get(accountId, role)
    return this._mapFolder(row)
  }

  listFolders(accountId = null) {
    const sql = accountId
      ? `SELECT f.*,
          COALESCE(mc.total_count, 0) AS total_count,
          COALESCE(mc.unread_count, 0) AS unread_count
         FROM folders f
         LEFT JOIN (
           SELECT folder_id,
             COUNT(*) AS total_count,
             SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread_count
           FROM messages
           WHERE account_id = ?
           GROUP BY folder_id
         ) mc ON mc.folder_id = f.id
         WHERE f.account_id = ?
         ORDER BY
          CASE f.role WHEN 'inbox' THEN 1 WHEN 'starred' THEN 2 WHEN 'drafts' THEN 3 WHEN 'sent' THEN 4 WHEN 'archive' THEN 5 WHEN 'junk' THEN 6 WHEN 'trash' THEN 7 ELSE 20 END,
          f.name ASC`
      : `SELECT f.*,
          COALESCE(mc.total_count, 0) AS total_count,
          COALESCE(mc.unread_count, 0) AS unread_count
         FROM folders f
         LEFT JOIN (
           SELECT account_id, folder_id,
             COUNT(*) AS total_count,
             SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread_count
           FROM messages
           GROUP BY account_id, folder_id
         ) mc ON mc.account_id = f.account_id AND mc.folder_id = f.id
         ORDER BY f.account_id,
          CASE f.role WHEN 'inbox' THEN 1 WHEN 'starred' THEN 2 WHEN 'drafts' THEN 3 WHEN 'sent' THEN 4 WHEN 'archive' THEN 5 WHEN 'junk' THEN 6 WHEN 'trash' THEN 7 ELSE 20 END,
          f.name ASC`
    const rows = accountId ? this.db.prepare(sql).all(accountId, accountId) : this.db.prepare(sql).all()
    return rows.map((r) => this._mapFolder(r))
  }

  getExistingUids(folderId) {
    const rows = this.db.prepare('SELECT uid, is_read, is_starred FROM messages WHERE folder_id = ?').all(folderId)
    const map = new Map()
    for (const r of rows) {
      map.set(r.uid, { isRead: Boolean(r.is_read), isStarred: Boolean(r.is_starred) })
    }
    return map
  }

  getUnifiedCounts() {
    const msgRow = this.db
      .prepare(
        `SELECT
          SUM(CASE WHEN folder_role = 'inbox' THEN 1 ELSE 0 END) AS inbox_total,
          SUM(CASE WHEN folder_role = 'inbox' AND is_read = 0 THEN 1 ELSE 0 END) AS inbox_unread,
          SUM(CASE WHEN is_read = 0 AND folder_role NOT IN ('trash', 'junk') THEN 1 ELSE 0 END) AS unread_total,
          SUM(CASE WHEN is_starred = 1 AND folder_role != 'trash' THEN 1 ELSE 0 END) AS starred_total,
          SUM(CASE WHEN folder_role = 'sent' THEN 1 ELSE 0 END) AS sent_total,
          SUM(CASE WHEN folder_role = 'archive' THEN 1 ELSE 0 END) AS archive_total,
          SUM(CASE WHEN folder_role = 'trash' THEN 1 ELSE 0 END) AS trash_total,
          SUM(CASE WHEN folder_role = 'junk' THEN 1 ELSE 0 END) AS junk_total,
          SUM(CASE WHEN folder_role NOT IN ('trash', 'junk') THEN 1 ELSE 0 END) AS all_total
         FROM messages`,
      )
      .get()
    const draftsRow = this.db.prepare(`SELECT COUNT(*) AS count FROM drafts WHERE status = 'draft'`).get()

    return {
      inboxTotal: Number(msgRow?.inbox_total || 0),
      inboxUnread: Number(msgRow?.inbox_unread || 0),
      unreadTotal: Number(msgRow?.unread_total || 0),
      starredTotal: Number(msgRow?.starred_total || 0),
      sentTotal: Number(msgRow?.sent_total || 0),
      archiveTotal: Number(msgRow?.archive_total || 0),
      trashTotal: Number(msgRow?.trash_total || 0),
      junkTotal: Number(msgRow?.junk_total || 0),
      allTotal: Number(msgRow?.all_total || 0),
      draftsTotal: Number(draftsRow?.count || 0),
    }
  }

  getLatestUnreadInboxMessage() {
    const row = this.db
      .prepare(
        `SELECT
          m.id, m.account_id, m.thread_id, m.subject, m.from_name, m.from_address,
          m.snippet, m.sent_at,
          a.name AS account_name, a.email AS account_email, a.color AS account_color
         FROM messages m
         LEFT JOIN accounts a ON a.id = m.account_id
         WHERE m.folder_role = 'inbox' AND m.is_read = 0
         ORDER BY m.sent_at DESC, m.created_at DESC
         LIMIT 1`,
      )
      .get()
    if (!row) return null
    return {
      messageId: row.id,
      threadId: row.thread_id,
      accountId: row.account_id,
      accountName: row.account_name || '',
      accountEmail: row.account_email || '',
      accountColor: row.account_color || '#2563eb',
      subject: row.subject || '(无主题)',
      fromName: row.from_name || '',
      fromAddress: row.from_address || '',
      snippet: row.snippet || '',
      sentAt: Number(row.sent_at || 0),
    }
  }

  // ────────────────────────── Messages & Threads ──────────────────────────

  _resolveThreadId(accountId, { messageId, inReplyTo, references = [], subject, subjectNorm, sentAt }) {
    const candidateIds = []
    if (inReplyTo) candidateIds.push(inReplyTo)
    for (const r of references) {
      if (r && !candidateIds.includes(r)) candidateIds.push(r)
    }
    if (messageId && !candidateIds.includes(messageId)) candidateIds.push(messageId)

    const matchedThreads = new Set()
    if (candidateIds.length) {
      const findByMsgId = this.db.prepare('SELECT DISTINCT thread_id FROM messages WHERE message_id = ?')
      const findByRef = this.db.prepare(
        'SELECT DISTINCT thread_id FROM messages WHERE in_reply_to = ? LIMIT 4',
      )
      for (const cid of candidateIds) {
        for (const r of findByMsgId.all(cid)) matchedThreads.add(r.thread_id)
        for (const r of findByRef.all(cid)) matchedThreads.add(r.thread_id)
      }
    }

    if (matchedThreads.size > 0) {
      const sorted = [...matchedThreads].sort()
      const canonical = sorted[0]
      if (sorted.length > 1) {
        const mergeStmt = this.db.prepare('UPDATE messages SET thread_id = ? WHERE thread_id = ?')
        for (let i = 1; i < sorted.length; i += 1) {
          mergeStmt.run(canonical, sorted[i])
        }
      }
      return canonical
    }

    // Subject fallback for reply emails missing In-Reply-To / References
    if (subjectNorm && isReplySubject(subject)) {
      const windowStart = (sentAt || nowMs()) - 30 * 86400 * 1000
      const match = this.db
        .prepare(
          `SELECT thread_id FROM messages
           WHERE account_id = ? AND subject_norm = ? AND sent_at >= ?
           ORDER BY sent_at DESC LIMIT 1`,
        )
        .get(accountId, subjectNorm, windowStart)
      if (match?.thread_id) return match.thread_id
    }

    const seed = references[0] || inReplyTo || messageId || `${accountId}:${subjectNorm}:${sentAt}:${randomUUID()}`
    return `thr_${sha16(`${accountId}::${seed}`)}`
  }

  _recordContacts(entries = [], seenAt = nowMs()) {
    const stmt = this.db.prepare(
      `INSERT INTO contacts (address, name, last_seen_at, interaction_count)
       VALUES (?, ?, ?, 1)
       ON CONFLICT(address) DO UPDATE SET
         name = CASE WHEN excluded.name != '' THEN excluded.name ELSE contacts.name END,
         last_seen_at = MAX(contacts.last_seen_at, excluded.last_seen_at),
         interaction_count = contacts.interaction_count + 1`,
    )
    for (const item of entries) {
      if (!item?.address || !item.address.includes('@')) continue
      stmt.run(item.address.toLowerCase(), item.name || '', seenAt)
    }
  }

  /**
   * Persist a parsed email + optional raw `.eml` buffer + attachment files.
   */
  async upsertMessage({
    accountId,
    folderId,
    folderRole = 'inbox',
    uid = 0,
    parsed,
    rawSource = null,
    isRead = false,
    isStarred = false,
    isDraft = false,
    flags = [],
    receivedAt = nowMs(),
  }) {
    const now = nowMs()
    const effectiveUid = Number(uid) || 0
    const id = `msg_${sha16(`${accountId}::${folderId}::${effectiveUid || parsed.messageId || randomUUID()}`)}`
    const messageId = normalizeMessageId(parsed.messageId)
    const inReplyTo = normalizeMessageId(parsed.inReplyTo)
    const references = Array.isArray(parsed.references) ? parsed.references.map(normalizeMessageId).filter(Boolean) : []
    const subject = String(parsed.subject || '(无主题)')
    const subjectNorm = parsed.subjectNorm || normalizeSubject(subject)
    const sentAt = Number(parsed.sentAt) || Number(receivedAt) || now

    const existing = this.db.prepare('SELECT id, thread_id, labels_json FROM messages WHERE id = ?').get(id)
    const threadId =
      existing?.thread_id ||
      this._resolveThreadId(accountId, { messageId, inReplyTo, references, subject, subjectNorm, sentAt })

    let emlPath = ''
    let sizeBytes = 0
    if (rawSource) {
      const buf = Buffer.isBuffer(rawSource) ? rawSource : Buffer.from(rawSource)
      sizeBytes = buf.length
      const rel = join(accountId, `${id}.eml`)
      const full = join(this.blobsDir, rel)
      await mkdir(dirname(full), { recursive: true })
      await writeFile(full, buf, { mode: 0o600 })
      emlPath = rel
    }

    const attachments = Array.isArray(parsed.attachments) ? parsed.attachments : []
    const nonInlineNames = attachments.filter((a) => !a.isInline).map((a) => a.filename)
    const allNames = attachments.map((a) => a.filename)
    const hasAttachments = nonInlineNames.length > 0 ? 1 : 0
    const attachmentNames = allNames.join(' ')

    const toArr = Array.isArray(parsed.to) ? parsed.to : []
    const ccArr = Array.isArray(parsed.cc) ? parsed.cc : []
    const bccArr = Array.isArray(parsed.bcc) ? parsed.bcc : []
    const replyToArr = Array.isArray(parsed.replyTo) ? parsed.replyTo : []
    const fromName = String(parsed.from?.name || '')
    const fromAddress = String(parsed.from?.address || '').toLowerCase()

    const labelsJson = existing?.labels_json || '[]'
    const flagsJson = JSON.stringify(Array.isArray(flags) ? flags : [])

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO messages (
            id, account_id, folder_id, folder_role, uid,
            message_id, thread_id, in_reply_to, references_json,
            subject, subject_norm, from_name, from_address,
            to_json, cc_json, bcc_json, reply_to_json,
            sent_at, received_at, snippet, plain_text, clean_markdown,
            raw_html, html_safe, blocked_remote_images,
            eml_path, size_bytes, is_read, is_starred, is_draft,
            has_attachments, attachment_names, labels_json, flags_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          accountId,
          folderId,
          folderRole,
          effectiveUid,
          messageId,
          threadId,
          inReplyTo,
          JSON.stringify(references),
          subject,
          subjectNorm,
          fromName,
          fromAddress,
          JSON.stringify(toArr),
          JSON.stringify(ccArr),
          JSON.stringify(bccArr),
          JSON.stringify(replyToArr),
          sentAt,
          Number(receivedAt) || sentAt,
          String(parsed.snippet || ''),
          String(parsed.plainText || ''),
          String(parsed.cleanMarkdown || ''),
          String(parsed.rawHtml || ''),
          String(parsed.htmlSafe || ''),
          Number(parsed.blockedRemoteImages || 0),
          emlPath,
          sizeBytes,
          isRead ? 1 : 0,
          isStarred ? 1 : 0,
          isDraft ? 1 : 0,
          hasAttachments,
          attachmentNames,
          labelsJson,
          flagsJson,
          now,
          now,
        )
    } else {
      this.db
        .prepare(
          `UPDATE messages SET
            folder_role = ?, subject = ?, subject_norm = ?,
            snippet = ?, plain_text = ?, clean_markdown = ?,
            raw_html = ?, html_safe = ?, blocked_remote_images = ?,
            eml_path = CASE WHEN ? != '' THEN ? ELSE eml_path END,
            size_bytes = CASE WHEN ? > 0 THEN ? ELSE size_bytes END,
            is_read = ?, is_starred = ?, is_draft = ?,
            has_attachments = ?, attachment_names = ?, flags_json = ?,
            updated_at = ?
           WHERE id = ?`,
        )
        .run(
          folderRole,
          subject,
          subjectNorm,
          String(parsed.snippet || ''),
          String(parsed.plainText || ''),
          String(parsed.cleanMarkdown || ''),
          String(parsed.rawHtml || ''),
          String(parsed.htmlSafe || ''),
          Number(parsed.blockedRemoteImages || 0),
          emlPath,
          emlPath,
          sizeBytes,
          sizeBytes,
          isRead ? 1 : 0,
          isStarred ? 1 : 0,
          isDraft ? 1 : 0,
          hasAttachments,
          attachmentNames,
          flagsJson,
          now,
          id,
        )
    }

    // Update FTS index
    this.db.prepare('DELETE FROM messages_fts WHERE message_pk = ?').run(id)
    const fromText = [fromName, fromAddress].filter(Boolean).join(' ')
    const toText = [...toArr, ...ccArr].map((x) => `${x.name || ''} ${x.address || ''}`).join(' ')
    this.db
      .prepare(
        `INSERT INTO messages_fts (message_pk, subject, from_text, to_text, body_text, attachment_names)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, subject, fromText, toText, String(parsed.cleanMarkdown || parsed.plainText || ''), attachmentNames)

    // Save attachments
    if (attachments.length > 0) {
      this.db.prepare('DELETE FROM attachments WHERE message_pk = ?').run(id)
      const insAtt = this.db.prepare(
        `INSERT INTO attachments (id, message_pk, account_id, ordinal, filename, mime_type, size_bytes, content_id, is_inline, storage_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const att of attachments) {
        const attId = `att_${sha16(`${id}::${att.ordinal}::${att.filename}`)}`
        const safeName = safeFileSegment(att.filename, `attachment-${att.ordinal + 1}`)
        const rel = join(accountId, `${attId}-${safeName}`)
        const full = join(this.attachmentsDir, rel)
        if (att.content && att.content.length > 0) {
          await mkdir(dirname(full), { recursive: true })
          await writeFile(full, att.content, { mode: 0o600 })
        }
        insAtt.run(
          attId,
          id,
          accountId,
          att.ordinal || 0,
          att.filename || safeName,
          att.mimeType || 'application/octet-stream',
          Number(att.size || att.content?.length || 0),
          att.contentId || '',
          att.isInline ? 1 : 0,
          rel,
        )
      }
    }

    this._recordContacts([{ name: fromName, address: fromAddress }, ...toArr, ...ccArr], sentAt)

    return { id, threadId, isNew: !existing }
  }

  updateMessageFlags(messageId, { isRead, isStarred, labels } = {}) {
    const sets = ['updated_at = ?']
    const vals = [nowMs()]
    if (isRead !== undefined) {
      sets.push('is_read = ?')
      vals.push(isRead ? 1 : 0)
    }
    if (isStarred !== undefined) {
      sets.push('is_starred = ?')
      vals.push(isStarred ? 1 : 0)
    }
    if (Array.isArray(labels)) {
      sets.push('labels_json = ?')
      vals.push(JSON.stringify([...new Set(labels.map((s) => String(s || '').trim()).filter(Boolean))]))
    }
    vals.push(messageId)
    this.db.prepare(`UPDATE messages SET ${sets.join(', ')} WHERE id = ?`).run(...vals)
    return this.getMessage(messageId, { includeBody: false })
  }

  moveMessageFolder(messageId, targetFolderId, targetRole, newUid = null) {
    const now = nowMs()
    if (newUid != null) {
      this.db
        .prepare('UPDATE messages SET folder_id = ?, folder_role = ?, uid = ?, updated_at = ? WHERE id = ?')
        .run(targetFolderId, targetRole, newUid, now, messageId)
    } else {
      this.db
        .prepare('UPDATE messages SET folder_id = ?, folder_role = ?, updated_at = ? WHERE id = ?')
        .run(targetFolderId, targetRole, now, messageId)
    }
    return this.getMessage(messageId, { includeBody: false })
  }

  deleteMessageLocal(messageId) {
    this.db.prepare('DELETE FROM messages_fts WHERE message_pk = ?').run(messageId)
    this.db.prepare('DELETE FROM messages WHERE id = ?').run(messageId)
  }

  _mapMessage(row, { includeBody = false } = {}) {
    if (!row) return null
    const base = {
      id: row.id,
      accountId: row.account_id,
      folderId: row.folder_id,
      folderRole: row.folder_role,
      uid: row.uid,
      messageId: row.message_id,
      threadId: row.thread_id,
      inReplyTo: row.in_reply_to,
      references: parseJson(row.references_json, []),
      subject: row.subject,
      from: { name: row.from_name, address: row.from_address },
      to: parseJson(row.to_json, []),
      cc: parseJson(row.cc_json, []),
      bcc: parseJson(row.bcc_json, []),
      replyTo: parseJson(row.reply_to_json, []),
      sentAt: row.sent_at,
      receivedAt: row.received_at,
      snippet: row.snippet,
      isRead: Boolean(row.is_read),
      isStarred: Boolean(row.is_starred),
      isDraft: Boolean(row.is_draft),
      hasAttachments: Boolean(row.has_attachments),
      blockedRemoteImages: Number(row.blocked_remote_images || 0),
      labels: parseJson(row.labels_json, []),
      flags: parseJson(row.flags_json, []),
      sizeBytes: row.size_bytes || 0,
    }
    if (includeBody) {
      base.plainText = row.plain_text || ''
      base.cleanMarkdown = row.clean_markdown || ''
      base.rawHtml = row.raw_html || ''
      base.htmlSafe = row.html_safe || ''
    }
    return base
  }

  getMessage(messageId, { includeBody = true, includeRawHtml = true } = {}) {
    const cols = !includeBody
      ? MESSAGE_META_COLUMNS
      : includeRawHtml
        ? '*'
        : MESSAGE_BODY_NO_RAW_COLUMNS
    const row = this.db.prepare(`SELECT ${cols} FROM messages WHERE id = ?`).get(messageId)
    if (!row) return null
    const msg = this._mapMessage(row, { includeBody })
    msg.attachments = this.listAttachments(messageId)
    return msg
  }

  listAttachments(messageId) {
    const rows = this.db
      .prepare('SELECT * FROM attachments WHERE message_pk = ? ORDER BY ordinal ASC')
      .all(messageId)
    return rows.map((r) => ({
      id: r.id,
      messageId: r.message_pk,
      accountId: r.account_id,
      ordinal: r.ordinal,
      filename: r.filename,
      mimeType: r.mime_type,
      sizeBytes: r.size_bytes,
      contentId: r.content_id,
      isInline: Boolean(r.is_inline),
      storagePath: r.storage_path,
    }))
  }

  getAttachment(attachmentId) {
    const row = this.db.prepare('SELECT * FROM attachments WHERE id = ?').get(attachmentId)
    if (!row) return null
    return {
      id: row.id,
      messageId: row.message_pk,
      accountId: row.account_id,
      ordinal: row.ordinal,
      filename: row.filename,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      contentId: row.content_id,
      isInline: Boolean(row.is_inline),
      storagePath: row.storage_path,
    }
  }

  async readAttachmentContent(attachment) {
    if (!attachment?.storagePath) return null
    const full = resolve(this.attachmentsDir, attachment.storagePath)
    if (!full.startsWith(this.attachmentsDir + sep)) {
      throw new Error('附件路径非法')
    }
    try {
      return await readFile(full)
    } catch (err) {
      if (err?.code === 'ENOENT') return null
      throw err
    }
  }

  /**
   * Unified or scoped thread listing with structured filters and FTS5 + CJK substring search.
   */
  listThreads({
    scope = 'unified', // 'unified' | 'account'
    accountId = '',
    folderId = '',
    folderRole = 'inbox', // 'inbox' | 'unread' | 'starred' | 'sent' | 'archive' | 'trash' | 'junk' | 'all'
    query = '',
    unreadOnly = false,
    starredOnly = false,
    hasAttachments = false,
    from = '',
    label = '',
    limit = 50,
    offset = 0,
  } = {}) {
    const where = []
    const params = []

    if (accountId) {
      where.push('m.account_id = ?')
      params.push(accountId)
    }
    if (folderId) {
      where.push('m.folder_id = ?')
      params.push(folderId)
    } else if (folderRole === 'unread') {
      where.push("m.is_read = 0 AND m.folder_role NOT IN ('trash', 'junk')")
    } else if (folderRole === 'starred') {
      where.push("m.is_starred = 1 AND m.folder_role != 'trash'")
    } else if (folderRole === 'all') {
      where.push("m.folder_role NOT IN ('trash', 'junk')")
    } else if (folderRole) {
      where.push('m.folder_role = ?')
      params.push(folderRole)
    }

    if (unreadOnly) where.push('m.is_read = 0')
    if (starredOnly) where.push('m.is_starred = 1')
    if (hasAttachments) where.push('m.has_attachments = 1')
    if (from) {
      where.push('(LOWER(m.from_address) LIKE ? OR LOWER(m.from_name) LIKE ?)')
      const pat = `%${String(from).trim().toLowerCase()}%`
      params.push(pat, pat)
    }
    if (label) {
      where.push('m.labels_json LIKE ?')
      params.push(`%"${String(label).replace(/["%_]/g, '')}"%`)
    }

    // Parse simple structured query operators like `from:xxx`, `is:unread`, `is:starred`, `has:attachment`
    const freeTerms = []
    for (const token of String(query || '').trim().split(/\s+/).filter(Boolean)) {
      const lower = token.toLowerCase()
      if (lower.startsWith('from:')) {
        const val = lower.slice(5).trim()
        if (val) {
          where.push('(LOWER(m.from_address) LIKE ? OR LOWER(m.from_name) LIKE ?)')
          params.push(`%${val}%`, `%${val}%`)
        }
      } else if (lower === 'is:unread' || lower === 'unread') {
        where.push('m.is_read = 0')
      } else if (lower === 'is:starred' || lower === 'starred') {
        where.push('m.is_starred = 1')
      } else if (lower === 'has:attachment' || lower === 'has:attachments') {
        where.push('m.has_attachments = 1')
      } else {
        freeTerms.push(token)
      }
    }

    if (freeTerms.length > 0) {
      // Combine FTS5 match (for fast indexed ASCII/tokenized search) + LIKE match (guaranteed CJK/substring recall)
      for (const term of freeTerms) {
        const cleanFts = term.replace(/["'()*^:+-]/g, ' ').trim()
        const likePat = `%${term.toLowerCase()}%`
        if (cleanFts && /^[a-z0-9_.\-@]+$/i.test(cleanFts) && cleanFts.length >= 2) {
          where.push(
            `(m.id IN (SELECT message_pk FROM messages_fts WHERE messages_fts MATCH ?)
              OR LOWER(m.subject) LIKE ? OR LOWER(m.from_name) LIKE ? OR LOWER(m.from_address) LIKE ?
              OR LOWER(m.plain_text) LIKE ? OR LOWER(m.attachment_names) LIKE ?)`,
          )
          params.push(`"${cleanFts.replace(/"/g, '""')}"*`, likePat, likePat, likePat, likePat, likePat)
        } else {
          where.push(
            `(LOWER(m.subject) LIKE ? OR LOWER(m.from_name) LIKE ? OR LOWER(m.from_address) LIKE ?
              OR LOWER(m.plain_text) LIKE ? OR LOWER(m.attachment_names) LIKE ?)`,
          )
          params.push(likePat, likePat, likePat, likePat, likePat)
        }
      }
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const cappedLimit = Math.min(200, Math.max(1, Number(limit) || 50))
    const safeOffset = Math.max(0, Number(offset) || 0)

    const countRow = this.db
      .prepare(`SELECT COUNT(DISTINCT m.thread_id) AS total FROM messages m ${whereSql}`)
      .get(...params)

    const threadRows = this.db
      .prepare(
        `SELECT
          m.thread_id,
          MAX(m.sent_at) AS latest_at,
          COUNT(*) AS message_count,
          SUM(CASE WHEN m.is_read = 0 THEN 1 ELSE 0 END) AS unread_count,
          MAX(m.is_starred) AS has_starred,
          MAX(m.has_attachments) AS has_attachments
         FROM messages m
         ${whereSql}
         GROUP BY m.thread_id
         ORDER BY latest_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, cappedLimit, safeOffset)

    const accountsById = new Map(this.listAccounts().map((a) => [a.id, a]))
    const getLatestMsg = this.db.prepare(
      `SELECT id, account_id, folder_id, folder_role, subject, snippet, from_name, from_address, labels_json
       FROM messages WHERE thread_id = ? ORDER BY sent_at DESC, created_at DESC LIMIT 1`,
    )
    const getParticipants = this.db.prepare(
      `SELECT from_name, from_address FROM messages WHERE thread_id = ? ORDER BY sent_at ASC`,
    )

    const items = threadRows.map((tr) => {
      const latest = getLatestMsg.get(tr.thread_id)
      const acc = latest ? accountsById.get(latest.account_id) : null
      const seenSenders = new Set()
      const participants = []
      for (const p of getParticipants.all(tr.thread_id)) {
        const key = (p.from_address || p.from_name || '').toLowerCase()
        if (!key || seenSenders.has(key)) continue
        seenSenders.add(key)
        participants.push({ name: p.from_name, address: p.from_address })
      }
      return {
        threadId: tr.thread_id,
        latestMessageId: latest?.id || '',
        accountId: latest?.account_id || '',
        accountName: acc?.name || '',
        accountEmail: acc?.email || '',
        accountColor: acc?.color || '#2563eb',
        folderId: latest?.folder_id || '',
        folderRole: latest?.folder_role || 'inbox',
        subject: latest?.subject || '(无主题)',
        snippet: latest?.snippet || '',
        from: { name: latest?.from_name || '', address: latest?.from_address || '' },
        participants,
        latestAt: tr.latest_at || 0,
        messageCount: Number(tr.message_count || 1),
        unreadCount: Number(tr.unread_count || 0),
        isUnread: Number(tr.unread_count || 0) > 0,
        isStarred: Boolean(tr.has_starred),
        hasAttachments: Boolean(tr.has_attachments),
        labels: parseJson(latest?.labels_json, []),
      }
    })

    return {
      total: Number(countRow?.total || 0),
      limit: cappedLimit,
      offset: safeOffset,
      items,
    }
  }

  getThread(threadId, { includeBody = true, includeRawHtml = true } = {}) {
    const cols = !includeBody
      ? MESSAGE_META_COLUMNS
      : includeRawHtml
        ? '*'
        : MESSAGE_BODY_NO_RAW_COLUMNS
    const rows = this.db
      .prepare(`SELECT ${cols} FROM messages WHERE thread_id = ? ORDER BY sent_at ASC, created_at ASC`)
      .all(threadId)
    if (!rows.length) return null
    const account = this.getAccount(rows[0].account_id)
    const attByMsg = new Map()
    if (rows.length === 1) {
      attByMsg.set(rows[0].id, this.listAttachments(rows[0].id))
    } else {
      const placeholders = rows.map(() => '?').join(', ')
      const attRows = this.db
        .prepare(`SELECT * FROM attachments WHERE message_pk IN (${placeholders}) ORDER BY message_pk ASC, ordinal ASC`)
        .all(...rows.map((r) => r.id))
      for (const r of attRows) {
        let list = attByMsg.get(r.message_pk)
        if (!list) {
          list = []
          attByMsg.set(r.message_pk, list)
        }
        list.push({
          id: r.id,
          messageId: r.message_pk,
          accountId: r.account_id,
          ordinal: r.ordinal,
          filename: r.filename,
          mimeType: r.mime_type,
          sizeBytes: r.size_bytes,
          contentId: r.content_id,
          isInline: Boolean(r.is_inline),
          storagePath: r.storage_path,
        })
      }
    }
    const messages = rows.map((r) => {
      const m = this._mapMessage(r, { includeBody })
      m.attachments = attByMsg.get(r.id) || []
      return m
    })
    return {
      threadId,
      accountId: rows[0].account_id,
      accountName: account?.name || '',
      accountEmail: account?.email || '',
      accountColor: account?.color || '#2563eb',
      subject: messages[messages.length - 1]?.subject || messages[0]?.subject || '(无主题)',
      messageCount: messages.length,
      unreadCount: messages.filter((m) => !m.isRead).length,
      isStarred: messages.some((m) => m.isStarred),
      messages,
    }
  }

  // ────────────────────────── Drafts ──────────────────────────

  _mapDraft(row) {
    if (!row) return null
    return {
      id: row.id,
      accountId: row.account_id,
      mode: row.mode,
      replyToMessageId: row.reply_to_message_pk,
      threadId: row.thread_id,
      inReplyTo: row.in_reply_to,
      references: parseJson(row.references_json, []),
      to: parseJson(row.to_json, []),
      cc: parseJson(row.cc_json, []),
      bcc: parseJson(row.bcc_json, []),
      subject: row.subject,
      bodyMarkdown: row.body_markdown,
      attachments: parseJson(row.attachments_json, []),
      origin: row.origin,
      aiRationale: row.ai_rationale,
      status: row.status,
      sentAt: row.sent_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  listDrafts({ status = 'draft', accountId = '' } = {}) {
    const where = []
    const params = []
    if (status) {
      where.push('status = ?')
      params.push(status)
    }
    if (accountId) {
      where.push('account_id = ?')
      params.push(accountId)
    }
    const sql = `SELECT * FROM drafts ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC`
    return this.db.prepare(sql).all(...params).map((r) => this._mapDraft(r))
  }

  getDraft(draftId) {
    const row = this.db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId)
    return this._mapDraft(row)
  }

  saveDraft(input) {
    const now = nowMs()
    const id = input.id || `drf_${randomUUID().slice(0, 12)}`
    const existing = this.getDraft(id)
    const accountId = String(input.accountId ?? existing?.accountId ?? '')
    const mode = String(input.mode ?? existing?.mode ?? 'new')
    const replyToMessageId = String(input.replyToMessageId ?? existing?.replyToMessageId ?? '')
    const threadId = String(input.threadId ?? existing?.threadId ?? '')
    const inReplyTo = String(input.inReplyTo ?? existing?.inReplyTo ?? '')
    const references = Array.isArray(input.references) ? input.references : existing?.references || []
    const to = Array.isArray(input.to) ? input.to : existing?.to || []
    const cc = Array.isArray(input.cc) ? input.cc : existing?.cc || []
    const bcc = Array.isArray(input.bcc) ? input.bcc : existing?.bcc || []
    const subject = String(input.subject ?? existing?.subject ?? '')
    const bodyMarkdown = String(input.bodyMarkdown ?? existing?.bodyMarkdown ?? '')
    const attachments = Array.isArray(input.attachments) ? input.attachments : existing?.attachments || []
    const origin = String(input.origin ?? existing?.origin ?? 'user')
    const aiRationale = String(input.aiRationale ?? existing?.aiRationale ?? '')
    const status = String(input.status ?? existing?.status ?? 'draft')

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO drafts (
            id, account_id, mode, reply_to_message_pk, thread_id,
            in_reply_to, references_json, to_json, cc_json, bcc_json,
            subject, body_markdown, attachments_json, origin, ai_rationale,
            status, sent_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          id,
          accountId,
          mode,
          replyToMessageId,
          threadId,
          inReplyTo,
          JSON.stringify(references),
          JSON.stringify(to),
          JSON.stringify(cc),
          JSON.stringify(bcc),
          subject,
          bodyMarkdown,
          JSON.stringify(attachments),
          origin,
          aiRationale,
          status,
          now,
          now,
        )
    } else {
      this.db
        .prepare(
          `UPDATE drafts SET
            account_id = ?, mode = ?, reply_to_message_pk = ?, thread_id = ?,
            in_reply_to = ?, references_json = ?, to_json = ?, cc_json = ?, bcc_json = ?,
            subject = ?, body_markdown = ?, attachments_json = ?,
            origin = ?, ai_rationale = ?, status = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          accountId,
          mode,
          replyToMessageId,
          threadId,
          inReplyTo,
          JSON.stringify(references),
          JSON.stringify(to),
          JSON.stringify(cc),
          JSON.stringify(bcc),
          subject,
          bodyMarkdown,
          JSON.stringify(attachments),
          origin,
          aiRationale,
          status,
          now,
          id,
        )
    }
    return this.getDraft(id)
  }

  markDraftSent(draftId) {
    const now = nowMs()
    this.db.prepare("UPDATE drafts SET status = 'sent', sent_at = ?, updated_at = ? WHERE id = ?").run(now, now, draftId)
    return this.getDraft(draftId)
  }

  deleteDraft(draftId) {
    this.db.prepare('DELETE FROM drafts WHERE id = ?').run(draftId)
  }

  async saveUploadFile({ filename, mimeType = 'application/octet-stream', content }) {
    const uploadId = `upl_${randomUUID().slice(0, 12)}`
    const safeName = safeFileSegment(filename, 'attachment')
    const rel = `${uploadId}-${safeName}`
    const full = join(this.uploadsDir, rel)
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content)
    await writeFile(full, buf, { mode: 0o600 })
    return {
      id: uploadId,
      filename: basename(String(filename || safeName)),
      mimeType,
      sizeBytes: buf.length,
      storagePath: rel,
    }
  }

  async readUploadFile(storagePath) {
    const full = resolve(this.uploadsDir, String(storagePath || ''))
    if (!full.startsWith(this.uploadsDir + sep)) throw new Error('上传文件路径非法')
    return await readFile(full)
  }

  // ────────────────────────── Triage Proposals ──────────────────────────

  createTriageProposal({ sessionId = '', summary = '', actions = [] }) {
    const id = `trg_${randomUUID().slice(0, 12)}`
    const now = nowMs()
    this.db
      .prepare(
        `INSERT INTO triage_proposals (id, session_id, summary, actions_json, status, created_at, resolved_at)
         VALUES (?, ?, ?, ?, 'pending', ?, NULL)`,
      )
      .run(id, sessionId, summary, JSON.stringify(actions), now)
    return this.getTriageProposal(id)
  }

  getTriageProposal(id) {
    const row = this.db.prepare('SELECT * FROM triage_proposals WHERE id = ?').get(id)
    if (!row) return null
    return {
      id: row.id,
      sessionId: row.session_id,
      summary: row.summary,
      actions: parseJson(row.actions_json, []),
      status: row.status,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at || null,
    }
  }

  listPendingTriageProposals() {
    return this.db
      .prepare("SELECT * FROM triage_proposals WHERE status = 'pending' ORDER BY created_at DESC LIMIT 20")
      .all()
      .map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        summary: row.summary,
        actions: parseJson(row.actions_json, []),
        status: row.status,
        createdAt: row.created_at,
        resolvedAt: row.resolved_at || null,
      }))
  }

  resolveTriageProposal(id, status) {
    this.db
      .prepare('UPDATE triage_proposals SET status = ?, resolved_at = ? WHERE id = ?')
      .run(status, nowMs(), id)
    return this.getTriageProposal(id)
  }

  // ────────────────────────── Contacts ──────────────────────────

  searchContacts(query = '', limit = 15) {
    const q = String(query || '').trim().toLowerCase()
    const capped = Math.min(50, Math.max(1, Number(limit) || 15))
    if (!q) {
      return this.db
        .prepare('SELECT address, name, interaction_count FROM contacts ORDER BY interaction_count DESC, last_seen_at DESC LIMIT ?')
        .all(capped)
        .map((r) => ({ address: r.address, name: r.name, count: r.interaction_count }))
    }
    const pat = `%${q}%`
    return this.db
      .prepare(
        `SELECT address, name, interaction_count FROM contacts
         WHERE LOWER(address) LIKE ? OR LOWER(name) LIKE ?
         ORDER BY interaction_count DESC, last_seen_at DESC LIMIT ?`,
      )
      .all(pat, pat, capped)
      .map((r) => ({ address: r.address, name: r.name, count: r.interaction_count }))
  }
}
