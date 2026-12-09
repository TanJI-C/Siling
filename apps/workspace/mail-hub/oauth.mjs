/**
 * OAuth 2.0 PKCE + Authorization Code flow manager for Gmail and Microsoft 365 / Outlook Edu.
 *
 * Uses the existing DSH local HTTP server callback route (`/api/mail.oauth.callback`)
 * so no extra listening port is needed. Automatically refreshes expired access tokens
 * using stored refresh tokens in `CredentialStore`.
 */

import { createHash, randomBytes } from 'node:crypto'

const PROVIDERS = {
  'oauth2-google': {
    id: 'google',
    label: 'Google (Gmail / Workspace)',
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['https://mail.google.com/', 'email', 'profile'],
    extraAuthParams: { access_type: 'offline', prompt: 'consent' },
  },
  'oauth2-microsoft': {
    id: 'microsoft',
    label: 'Microsoft (Outlook / Office 365)',
    authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scopes: [
      'offline_access',
      'https://outlook.office.com/IMAP.AccessAsUser.All',
      'https://outlook.office.com/SMTP.Send',
    ],
    extraAuthParams: { prompt: 'select_account' },
  },
}

function base64Url(buf) {
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function createPkce() {
  const verifier = base64Url(randomBytes(32))
  const challenge = base64Url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

export function getOAuthProviderSpec(authType) {
  return PROVIDERS[authType] || null
}

export class OAuthManager {
  /**
   * @param {{ credentials: import('./credentials.mjs').CredentialStore, fetchImpl?: typeof fetch }} options
   */
  constructor({ credentials, fetchImpl = globalThis.fetch }) {
    this.credentials = credentials
    this.fetchImpl = fetchImpl
    this.pending = new Map() // state -> { accountId, authType, clientId, clientSecret, verifier, redirectUri, createdAt }
    this._refreshLocks = new Map() // accountId -> Promise<string>
  }

  /**
   * Inspect non-sensitive token expiry metadata for proactive keep-alive scheduling.
   */
  async getTokenStatus(accountId) {
    const secrets = await this.credentials.get(accountId)
    const expiresAt = Number(secrets.oauthExpiresAt || 0) || null
    const now = Date.now()
    const msRemaining = expiresAt ? expiresAt - now : null
    return {
      hasAccessToken: Boolean(secrets.oauthAccessToken),
      hasRefreshToken: Boolean(secrets.oauthRefreshToken),
      expiresAt,
      msRemaining,
      expiringSoon: Boolean(expiresAt && msRemaining !== null && msRemaining <= 300_000),
    }
  }

  _gcPending() {
    const cutoff = Date.now() - 15 * 60 * 1000
    for (const [k, v] of this.pending) {
      if (v.createdAt < cutoff) this.pending.delete(k)
    }
  }

  /**
   * Generate a browser authorization URL with PKCE + CSRF state.
   */
  async startFlow({ accountId, authType, email = '', clientId, clientSecret = '', redirectUri }) {
    this._gcPending()
    const spec = getOAuthProviderSpec(authType)
    if (!spec) throw new Error(`不支持的 OAuth 类型：${authType}`)
    const cid = String(clientId || '').trim()
    if (!cid) throw new Error('请先填写 OAuth Client ID')
    if (!redirectUri) throw new Error('缺少 OAuth 回调地址')

    await this.credentials.set(accountId, {
      oauthClientId: cid,
      ...(clientSecret ? { oauthClientSecret: clientSecret } : {}),
    })

    const state = base64Url(randomBytes(24))
    const { verifier, challenge } = createPkce()
    this.pending.set(state, {
      accountId,
      authType,
      clientId: cid,
      clientSecret: String(clientSecret || ''),
      verifier,
      redirectUri,
      createdAt: Date.now(),
    })

    const url = new URL(spec.authUrl)
    url.searchParams.set('client_id', cid)
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('scope', spec.scopes.join(' '))
    url.searchParams.set('state', state)
    url.searchParams.set('code_challenge', challenge)
    url.searchParams.set('code_challenge_method', 'S256')
    if (email) url.searchParams.set('login_hint', email)
    for (const [k, v] of Object.entries(spec.extraAuthParams || {})) {
      url.searchParams.set(k, v)
    }

    return {
      state,
      authUrl: url.toString(),
      redirectUri,
      provider: spec.label,
    }
  }

  /**
   * Handle the OAuth2 redirect callback (`?code=...&state=...`).
   */
  async handleCallback({ code, state, error, errorDescription }) {
    this._gcPending()
    if (error) {
      throw new Error(`OAuth 授权失败：${error}${errorDescription ? ` (${errorDescription})` : ''}`)
    }
    const flow = this.pending.get(String(state || ''))
    if (!flow) {
      throw new Error('OAuth state 无效或已过期，请重新发起授权')
    }
    this.pending.delete(state)
    if (!code) throw new Error('OAuth 回调缺少 authorization code')

    const spec = getOAuthProviderSpec(flow.authType)
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(code),
      client_id: flow.clientId,
      redirect_uri: flow.redirectUri,
      code_verifier: flow.verifier,
    })
    if (flow.clientSecret) {
      body.set('client_secret', flow.clientSecret)
    }

    const res = await this.fetchImpl(spec.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.access_token) {
      throw new Error(`换取 OAuth Token 失败：${data.error_description || data.error || res.status}`)
    }

    const expiresIn = Math.max(60, Number(data.expires_in) || 3600)
    const expiresAt = Date.now() + expiresIn * 1000
    await this.credentials.set(flow.accountId, {
      oauthAccessToken: data.access_token,
      ...(data.refresh_token ? { oauthRefreshToken: data.refresh_token } : {}),
      oauthExpiresAt: expiresAt,
    })

    return {
      accountId: flow.accountId,
      expiresAt,
      hasRefreshToken: Boolean(data.refresh_token),
    }
  }

  /**
   * Return a valid access token for an account, refreshing automatically if expiring within `minTtlMs` (default 5 min)
   * or when `forceRefresh` is requested. Deduplicates concurrent refresh calls per account to avoid
   * invalidating rotating refresh tokens.
   */
  async ensureAccessToken(account, { forceRefresh = false, minTtlMs = 300_000 } = {}) {
    const secrets = await this.credentials.get(account.id, { bypassCache: forceRefresh })
    const now = Date.now()
    const safeBuffer = Math.max(60_000, Number(minTtlMs) || 300_000)
    if (!forceRefresh && secrets.oauthAccessToken && Number(secrets.oauthExpiresAt || 0) > now + safeBuffer) {
      return secrets.oauthAccessToken
    }
    if (!secrets.oauthRefreshToken) {
      if (!forceRefresh && secrets.oauthAccessToken) return secrets.oauthAccessToken
      throw new Error('OAuth 未完成授权或 Refresh Token 缺失，请重新在账号设置中点击「浏览器授权」')
    }

    if (this._refreshLocks.has(account.id)) {
      return await this._refreshLocks.get(account.id)
    }

    const refreshPromise = (async () => {
      // Re-check inside lock in case a concurrent caller just refreshed the token
      const latest = await this.credentials.get(account.id)
      if (!forceRefresh && latest.oauthAccessToken && Number(latest.oauthExpiresAt || 0) > Date.now() + safeBuffer) {
        return latest.oauthAccessToken
      }
      if (!latest.oauthRefreshToken) {
        throw new Error('OAuth 未完成授权或 Refresh Token 缺失，请重新在账号设置中点击「浏览器授权」')
      }

      const spec = getOAuthProviderSpec(account.authType)
      if (!spec) throw new Error(`账号认证类型不支持 OAuth 刷新：${account.authType}`)
      if (!latest.oauthClientId) throw new Error('缺少 OAuth Client ID，无法刷新令牌')

      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: latest.oauthRefreshToken,
        client_id: latest.oauthClientId,
      })
      if (latest.oauthClientSecret) {
        body.set('client_secret', latest.oauthClientSecret)
      }

      const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15_000) : undefined
      const res = await this.fetchImpl(spec.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        ...(signal ? { signal } : {}),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.access_token) {
        const errCode = data.error || ''
        const errDesc = data.error_description || errCode || res.status
        const err = new Error(`刷新 OAuth Token 失败：${errDesc}`)
        if (/invalid_grant|unauthorized_client|access_denied/i.test(`${errCode} ${errDesc}`)) {
          err.authenticationFailed = true
        }
        throw err
      }

      const expiresIn = Math.max(60, Number(data.expires_in) || 3600)
      const expiresAt = Date.now() + expiresIn * 1000
      await this.credentials.set(account.id, {
        oauthAccessToken: data.access_token,
        ...(data.refresh_token ? { oauthRefreshToken: data.refresh_token } : {}),
        oauthExpiresAt: expiresAt,
      })
      return data.access_token
    })().finally(() => {
      this._refreshLocks.delete(account.id)
    })

    this._refreshLocks.set(account.id, refreshPromise)
    return await refreshPromise
  }
}
