/**
 * Secure Credential Store for Mail Accounts.
 *
 * Strategy:
 * - On macOS (`darwin`), defaults to macOS Keychain via `/usr/bin/security`
 *   so account passwords / app passwords / OAuth refresh tokens never sit in
 *   plaintext JSON files.
 * - Supports an AES-256-GCM encrypted local vault (`vault.enc`, mode 0o600)
 *   as an automatic fallback when Keychain is unavailable (or explicitly
 *   selected via `backend: 'file'` / `MAIL_CREDENTIAL_BACKEND=file`, e.g. in tests).
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { execFile } from 'node:child_process'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const SERVICE_NAME = 'siling-mail-workspace'
const LEGACY_SERVICE_NAMES = Object.freeze(['library-mail-workspace'])

export function maskSecret(value) {
  const s = String(value || '').trim()
  if (!s) return ''
  if (s.length <= 4) return '••••'
  return `${s.slice(0, 2)}••••${s.slice(-2)}`
}

async function atomicWrite(filePath, content, mode = 0o600) {
  await mkdir(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmp, content, { mode })
    await chmod(tmp, mode).catch(() => {})
    await rename(tmp, filePath)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}

export class CredentialStore {
  /**
   * @param {{
   *   dataDir: string,
   *   backend?: 'auto' | 'keychain' | 'file',
   *   serviceName?: string,
   *   legacyServiceNames?: string[],
   *   cacheTtlMs?: number,
   *   execFileImpl?: typeof execFileAsync,
   *   platform?: string,
   * }} options
   */
  constructor({
    dataDir,
    backend,
    serviceName = SERVICE_NAME,
    legacyServiceNames = serviceName === SERVICE_NAME ? LEGACY_SERVICE_NAMES : [],
    cacheTtlMs = 60_000,
    execFileImpl = execFileAsync,
    platform = process.platform,
  }) {
    this.dataDir = dataDir
    this.serviceName = serviceName
    this.legacyServiceNames = Array.isArray(legacyServiceNames)
      ? [
          ...new Set(
            legacyServiceNames
              .map((name) => String(name || '').trim())
              .filter((name) => name && name !== this.serviceName),
          ),
        ]
      : []
    this.execFileImpl = execFileImpl
    this.platform = platform
    this.vaultPath = join(dataDir, 'credentials.vault.json')
    this.keyPath = join(dataDir, '.vault.key')
    const envBackend = process.env.MAIL_CREDENTIAL_BACKEND
    this.requestedBackend = backend || envBackend || 'auto'
    this.activeBackend = this._resolveBackend()
    this.cacheTtlMs = Math.max(0, Number(cacheTtlMs) || 0)
    this._keyCache = null
    this._cache = new Map() // accountId -> { value, fetchedAt }
    this._cacheVersions = new Map() // accountId -> monotonic write/invalidation version
    this._inflight = new Map() // accountId -> Promise<object>
    this._writeQueue = Promise.resolve()
  }

  _bumpVersion(accountId) {
    if (accountId) {
      this._cacheVersions.set(accountId, (this._cacheVersions.get(accountId) || 0) + 1)
    } else {
      for (const k of new Set([...this._cache.keys(), ...this._cacheVersions.keys(), ...this._inflight.keys()])) {
        this._cacheVersions.set(k, (this._cacheVersions.get(k) || 0) + 1)
      }
    }
  }

  invalidate(accountId = '') {
    this._bumpVersion(accountId)
    if (accountId) {
      this._cache.delete(accountId)
    } else {
      this._cache.clear()
    }
  }

  _resolveBackend() {
    if (this.requestedBackend === 'file') return 'file'
    if (this.requestedBackend === 'keychain') return this.platform === 'darwin' ? 'keychain' : 'file'
    return this.platform === 'darwin' ? 'keychain' : 'file'
  }

  _accountKey(accountId) {
    return `account:${String(accountId || '').trim()}`
  }

  async _ensureVaultKey() {
    if (this._keyCache) return this._keyCache
    try {
      const hex = (await readFile(this.keyPath, 'utf8')).trim()
      if (/^[a-f0-9]{64}$/i.test(hex)) {
        this._keyCache = Buffer.from(hex, 'hex')
        return this._keyCache
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    const raw = randomBytes(32)
    await atomicWrite(this.keyPath, raw.toString('hex') + '\n', 0o600)
    this._keyCache = raw
    return raw
  }

  async _encrypt(plainObj) {
    const master = await this._ensureVaultKey()
    const salt = randomBytes(16)
    const iv = randomBytes(12)
    const key = scryptSync(master, salt, 32)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const plaintext = Buffer.from(JSON.stringify(plainObj), 'utf8')
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()
    return {
      v: 1,
      alg: 'aes-256-gcm',
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    }
  }

  async _decrypt(blob) {
    if (!blob || blob.v !== 1 || !blob.data) return {}
    const master = await this._ensureVaultKey()
    const salt = Buffer.from(blob.salt, 'base64')
    const iv = Buffer.from(blob.iv, 'base64')
    const tag = Buffer.from(blob.tag, 'base64')
    const data = Buffer.from(blob.data, 'base64')
    const key = scryptSync(master, salt, 32)
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    const out = Buffer.concat([decipher.update(data), decipher.final()])
    return JSON.parse(out.toString('utf8'))
  }

  async _readFileVault() {
    try {
      const raw = JSON.parse(await readFile(this.vaultPath, 'utf8'))
      return await this._decrypt(raw)
    } catch (err) {
      if (err?.code === 'ENOENT') return {}
      throw err
    }
  }

  async _writeFileVault(map) {
    const enc = await this._encrypt(map)
    await atomicWrite(this.vaultPath, JSON.stringify(enc, null, 2) + '\n', 0o600)
  }

  async _keychainGet(accountId, serviceName = this.serviceName) {
    try {
      const { stdout } = await this.execFileImpl('/usr/bin/security', [
        'find-generic-password',
        '-s',
        serviceName,
        '-a',
        this._accountKey(accountId),
        '-w',
      ])
      const text = stdout.trim()
      if (!text) return null
      try {
        return JSON.parse(Buffer.from(text, 'base64').toString('utf8'))
      } catch {
        return JSON.parse(text)
      }
    } catch (err) {
      // Exit code 44 = item not found in macOS Keychain
      if (err?.code === 44 || /could not be found/i.test(String(err?.stderr || err?.message || ''))) {
        return null
      }
      throw err
    }
  }

  async _keychainSet(accountId, payload, serviceName = this.serviceName) {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
    await this.execFileImpl('/usr/bin/security', [
      'add-generic-password',
      '-U',
      '-s',
      serviceName,
      '-a',
      this._accountKey(accountId),
      '-w',
      encoded,
    ])
  }

  async _keychainDelete(accountId, serviceName = this.serviceName) {
    try {
      await this.execFileImpl('/usr/bin/security', [
        'delete-generic-password',
        '-s',
        serviceName,
        '-a',
        this._accountKey(accountId),
      ])
    } catch (err) {
      if (err?.code === 44 || /could not be found/i.test(String(err?.stderr || err?.message || ''))) return
      throw err
    }
  }

  async _migrateLegacyToPrimary(accountId, legacyValue, expectedVersion) {
    const run = async () => {
      if (this.activeBackend !== 'keychain') return
      if ((this._cacheVersions.get(accountId) || 0) !== expectedVersion) return
      const existingPrimary = await this._keychainGet(accountId, this.serviceName)
      if (existingPrimary) return
      await this._keychainSet(accountId, legacyValue, this.serviceName)
    }
    const queued = this._writeQueue.then(run, run)
    this._writeQueue = queued.catch(() => {})
    try {
      await queued
    } catch {
      // Best-effort copy into primary service; keep legacy read working even if write is denied.
    }
  }

  async _loadUncached(accountId, { migrateLegacy = true, expectedVersion = 0 } = {}) {
    if (this.activeBackend === 'keychain') {
      try {
        const res = await this._keychainGet(accountId, this.serviceName)
        if (res) return { ...res }
      } catch {
        this.activeBackend = 'file'
      }
      if (this.activeBackend === 'keychain') {
        for (const legacyService of this.legacyServiceNames) {
          let legacyRes = null
          try {
            legacyRes = await this._keychainGet(accountId, legacyService)
          } catch {
            // Legacy item unavailable/denied — try remaining legacy services without downgrading backend.
            continue
          }
          if (legacyRes) {
            if (migrateLegacy) {
              await this._migrateLegacyToPrimary(accountId, legacyRes, expectedVersion)
            }
            return { ...legacyRes }
          }
        }
      }
    }
    const map = await this._readFileVault()
    return map[accountId] ? { ...map[accountId] } : {}
  }

  /**
   * Read secret object `{ password, oauthClientSecret, oauthAccessToken, oauthRefreshToken, oauthExpiresAt }`.
   */
  async get(accountId, { bypassCache = false, migrateLegacy = true } = {}) {
    if (!accountId) return {}
    if (!bypassCache && this.cacheTtlMs > 0) {
      const cached = this._cache.get(accountId)
      if (cached && Date.now() - cached.fetchedAt < this.cacheTtlMs) {
        return { ...cached.value }
      }
      const inflight = this._inflight.get(accountId)
      if (inflight) {
        const val = await inflight
        return { ...val }
      }
    }

    const versionAtStart = this._cacheVersions.get(accountId) || 0
    const loadPromise = this._loadUncached(accountId, {
      migrateLegacy,
      expectedVersion: versionAtStart,
    }).then((val) => {
      if (this.cacheTtlMs > 0 && (this._cacheVersions.get(accountId) || 0) === versionAtStart) {
        this._cache.set(accountId, { value: { ...val }, fetchedAt: Date.now() })
      }
      return val
    })

    if (!bypassCache) {
      this._inflight.set(accountId, loadPromise)
      loadPromise.finally(() => {
        if (this._inflight.get(accountId) === loadPromise) {
          this._inflight.delete(accountId)
        }
      })
    }

    const loaded = await loadPromise
    return { ...loaded }
  }

  /**
   * Merge and store secret fields for an account. Passing empty string for a field preserves existing value unless `clearFields` includes it.
   */
  async set(accountId, patch = {}, { clearFields = [] } = {}) {
    if (!accountId) throw new Error('缺少账号 ID')
    const run = async () => {
      const existing = await this.get(accountId, { bypassCache: true, migrateLegacy: false })
      const next = { ...existing }
      const allowed = [
        'password',
        'oauthClientId',
        'oauthClientSecret',
        'oauthAccessToken',
        'oauthRefreshToken',
        'oauthExpiresAt',
      ]
      for (const k of allowed) {
        if (clearFields.includes(k)) {
          delete next[k]
          continue
        }
        if (k in patch && patch[k] !== undefined && patch[k] !== null) {
          if (k === 'oauthExpiresAt') {
            next[k] = Number(patch[k]) || 0
          } else if (String(patch[k]).length > 0) {
            next[k] = String(patch[k])
          }
        }
      }

      if (this.activeBackend === 'keychain') {
        try {
          await this._keychainSet(accountId, next)
          this._bumpVersion(accountId)
          if (this.cacheTtlMs > 0) {
            this._cache.set(accountId, { value: { ...next }, fetchedAt: Date.now() })
          }
          return { backend: 'keychain' }
        } catch {
          this.activeBackend = 'file'
        }
      }
      const map = await this._readFileVault()
      map[accountId] = next
      await this._writeFileVault(map)
      this._bumpVersion(accountId)
      if (this.cacheTtlMs > 0) {
        this._cache.set(accountId, { value: { ...next }, fetchedAt: Date.now() })
      }
      return { backend: 'file' }
    }
    this._writeQueue = this._writeQueue.then(run, run)
    return this._writeQueue
  }

  async remove(accountId) {
    if (!accountId) return
    const run = async () => {
      this._bumpVersion(accountId)
      this._cache.delete(accountId)
      if (this.activeBackend === 'keychain') {
        for (const svc of [this.serviceName, ...this.legacyServiceNames]) {
          try {
            await this._keychainDelete(accountId, svc)
          } catch {
            // fall through to clean remaining services / file backup
          }
        }
      }
      const map = await this._readFileVault()
      if (accountId in map) {
        delete map[accountId]
        await this._writeFileVault(map)
      }
      this._bumpVersion(accountId)
      this._cache.delete(accountId)
    }
    this._writeQueue = this._writeQueue.then(run, run)
    return this._writeQueue
  }

  /**
   * Non-sensitive summary safe to send to frontend UI.
   */
  summarize(secrets = {}) {
    return {
      backend: this.activeBackend,
      hasPassword: Boolean(secrets.password),
      passwordPreview: maskSecret(secrets.password),
      hasOAuthClient: Boolean(secrets.oauthClientId),
      oauthClientId: secrets.oauthClientId || '',
      hasOAuthClientSecret: Boolean(secrets.oauthClientSecret),
      hasOAuthTokens: Boolean(secrets.oauthRefreshToken || secrets.oauthAccessToken),
      oauthExpiresAt: Number(secrets.oauthExpiresAt || 0) || null,
    }
  }
}
