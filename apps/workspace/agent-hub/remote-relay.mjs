/**
 * Siling Built-in Remote Relay Manager (`remote-relay.mjs`)
 *
 * Manages:
 * 1. Persistent local CA + SAN server TLS certificates (730-day leaf validity for Apple TLS rules)
 *    plus an iOS/macOS `.mobileconfig` profile for 1-click CA trust on phones.
 * 2. Local Node `https` reverse proxy gateway (`127.0.0.1:3089` -> `127.0.0.1:<dshPort>`) that:
 *    - preserves the browser's original `Host` and `Origin` headers for DSH's `--trusted-host` gate,
 *    - streams SSE (`/api/uaw.events`, `/api/uaw.terminal.stream`) with zero buffering,
 *    - forwards WebSocket `Upgrade` connections bidirectionally,
 *    - appends `; Secure` to `Set-Cookie` headers on the HTTPS leg per DSH public-deployment spec.
 * 3. Managed `frpc` child process forwarding the local TLS port to the configured relay port
 *    (e.g. `203.0.113.10:18444`), cleanly stopped when Siling exits — zero OrbStack/Docker needed.
 */

import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  autoStart: true,
  mode: 'frp',
  serverAddr: '',
  serverPort: 7001,
  remotePort: 18444,
  authToken: '',
  clientName: 'siling',
  tlsPort: 3089,
  customDomain: '',
  customCertFile: '',
  customKeyFile: '',
  frpcPath: '',
})

const CA_DOWNLOAD_PREFIX = '/__siling_ca__/'
const HOST_PATTERN = /^[a-zA-Z0-9._:\-[\]]{1,253}$/
const CLIENT_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/

function clampPort(val, fallback, allowZero = false) {
  const n = Number(val)
  if (!Number.isInteger(n)) return fallback
  if (allowZero && n === 0) return 0
  if (n < 1 || n > 65535) return fallback
  return n
}

function cleanHost(val) {
  const s = String(val || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .trim()
  if (!s) return ''
  if (!HOST_PATTERN.test(s) || /\s/.test(s)) {
    throw new Error(`无效的主机名或 IP: ${s}`)
  }
  return s
}

function isIpLiteral(host) {
  return net.isIP(String(host || '').replace(/^\[|\]$/g, '')) !== 0
}

export function normalizeRelayConfig(raw = {}, prev = null) {
  const base = { ...DEFAULT_CONFIG, ...(prev || {}) }
  const input = raw && typeof raw === 'object' ? raw : {}
  const serverAddr =
    input.serverAddr !== undefined ? cleanHost(input.serverAddr) : cleanHost(base.serverAddr)
  const customDomain =
    input.customDomain !== undefined ? cleanHost(input.customDomain) : cleanHost(base.customDomain)
  const rawName = input.clientName !== undefined ? String(input.clientName || '').trim() : String(base.clientName || 'siling').trim()
  const clientName = rawName || 'siling'
  if (!CLIENT_NAME_PATTERN.test(clientName)) {
    throw new Error('设备标识只允许英文字母、数字、下划线或短横线（1-32 字符）')
  }

  let authToken = String(base.authToken || '')
  if (input.clearAuthToken === true) {
    authToken = ''
  } else if (typeof input.authToken === 'string' && input.authToken.trim() !== '') {
    authToken = input.authToken.trim()
  }

  return {
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : Boolean(base.enabled),
    autoStart: input.autoStart !== undefined ? Boolean(input.autoStart) : Boolean(base.autoStart),
    mode: 'frp',
    serverAddr,
    serverPort: clampPort(input.serverPort ?? base.serverPort, 7001),
    remotePort: clampPort(input.remotePort ?? base.remotePort, 18444),
    authToken,
    clientName,
    tlsPort: clampPort(input.tlsPort ?? base.tlsPort, 3089, true),
    customDomain,
    customCertFile:
      input.customCertFile !== undefined
        ? String(input.customCertFile || '').trim()
        : String(base.customCertFile || '').trim(),
    customKeyFile:
      input.customKeyFile !== undefined
        ? String(input.customKeyFile || '').trim()
        : String(base.customKeyFile || '').trim(),
    frpcPath:
      input.frpcPath !== undefined
        ? String(input.frpcPath || '').trim()
        : String(base.frpcPath || '').trim(),
  }
}

export function resolveRelayDataDir({ dshHome = process.env.DSH_HOME || '', defaultCwd = process.cwd() } = {}) {
  if (dshHome) {
    return join(dirname(dshHome), 'remote-relay')
  }
  return join(defaultCwd, 'data/runtime/dsh-siling/remote-relay')
}

export function computePublicUrl(config) {
  const host = config.customDomain || config.serverAddr
  if (!host) return ''
  const port = Number(config.remotePort || 443)
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  if (port === 443) return `https://${formattedHost}/`
  return `https://${formattedHost}:${port}/`
}

export function computeTrustedHosts(config) {
  const out = []
  for (const h of [config.serverAddr, config.customDomain]) {
    const clean = String(h || '').trim()
    if (clean && !out.includes(clean)) out.push(clean)
  }
  return out
}

export function extractArgvTrustedHosts(argv = process.argv) {
  const out = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '')
    if (arg === '--trusted-host' && argv[i + 1]) {
      out.push(String(argv[i + 1]).trim())
      i += 1
    } else if (arg.startsWith('--trusted-host=')) {
      out.push(arg.slice('--trusted-host='.length).trim())
    }
  }
  return out.filter(Boolean)
}

export function detectUpstreamPort(argv = process.argv, fallback = 3081) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '')
    if (arg === '--port' && argv[i + 1] && /^\d+$/.test(String(argv[i + 1]))) {
      return Number(argv[i + 1])
    }
    if (arg.startsWith('--port=')) {
      const p = arg.slice('--port='.length)
      if (/^\d+$/.test(p)) return Number(p)
    }
  }
  return fallback
}

export function appendSecureToSetCookie(headerValue) {
  const patchOne = (cookie) => {
    const text = String(cookie || '')
    if (!text) return text
    if (/;\s*secure\b/i.test(text)) return text
    return `${text}; Secure`
  }
  if (Array.isArray(headerValue)) return headerValue.map(patchOne)
  if (typeof headerValue === 'string') return patchOne(headerValue)
  return headerValue
}

export function buildMobileConfigXml(caPem, { label = 'Siling Local Relay CA' } = {}) {
  const b64 = String(caPem || '')
    .replace(/-----BEGIN CERTIFICATE-----/g, '')
    .replace(/-----END CERTIFICATE-----/g, '')
    .replace(/\s+/g, '')
  const rootUuid = createHash('sha256').update(`siling-ca-profile:${b64}`).digest('hex')
  const payloadUuid = createHash('sha256').update(`siling-ca-cert:${b64}`).digest('hex')
  const fmtUuid = (hex) =>
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`.toUpperCase()
  const wrapped = b64.replace(/(.{1,64})/g, '        $1\n').trimEnd()
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadCertificateFileName</key>
      <string>siling-local-ca.cer</string>
      <key>PayloadContent</key>
      <data>
${wrapped}
      </data>
      <key>PayloadDescription</key>
      <string>Trust TLS certificates issued by your local Siling Mac host for private mobile remote access.</string>
      <key>PayloadDisplayName</key>
      <string>${label}</string>
      <key>PayloadIdentifier</key>
      <string>com.siling.remote-relay.ca.cert</string>
      <key>PayloadType</key>
      <string>com.apple.security.root</string>
      <key>PayloadUUID</key>
      <string>${fmtUuid(payloadUuid)}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>Installs your personal Siling Root CA so iOS Safari and Siling PWA trust your Mac HTTPS relay without warnings.</string>
  <key>PayloadDisplayName</key>
  <string>${label}</string>
  <key>PayloadIdentifier</key>
  <string>com.siling.remote-relay.ca</string>
  <key>PayloadOrganization</key>
  <string>Siling Local Host</string>
  <key>PayloadRemovalDisallowed</key>
  <false/>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>${fmtUuid(rootUuid)}</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>
`
}

export function detectLanIpv4() {
  try {
    const ifs = networkInterfaces()
    for (const [name, addrs] of Object.entries(ifs)) {
      if (!Array.isArray(addrs)) continue
      if (/^(lo|utun|awdl|llw|bridge)/i.test(name)) continue
      for (const a of addrs) {
        if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) {
          return a.address
        }
      }
    }
  } catch {}
  return ''
}

export function findFrpcBinary(preferred = '') {
  const candidates = [
    preferred,
    '/opt/homebrew/bin/frpc',
    '/usr/local/bin/frpc',
    join(homedir(), '.local/bin/frpc'),
  ].filter(Boolean)
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  const pathDirs = String(process.env.PATH || '').split(':')
  for (const dir of pathDirs) {
    if (!dir) continue
    const candidate = join(dir, 'frpc')
    if (existsSync(candidate)) return candidate
  }
  return ''
}

function findOpensslBinary() {
  for (const p of ['/usr/bin/openssl', '/opt/homebrew/bin/openssl', '/usr/local/bin/openssl']) {
    if (existsSync(p)) return p
  }
  return 'openssl'
}

export function tcpProbe(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    if (!host || !port) {
      resolve(false)
      return
    }
    const socket = net.connect({ host, port: Number(port) })
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

export function classifyFrpcLog(text) {
  const s = String(text || '')
  if (/start proxy success/i.test(s)) return { state: 'connected', reason: '' }
  if (/port already used|port unavailable/i.test(s)) {
    return { state: 'error', code: 'port_used', reason: '公网端口已被其他设备占用，请更换空闲端口' }
  }
  if (/port not allowed/i.test(s)) {
    return { state: 'error', code: 'port_not_allowed', reason: '端口号不在中继服务端允许范围内' }
  }
  if (/token in login doesn't match|authorization failed|invalid token/i.test(s)) {
    return { state: 'error', code: 'bad_token', reason: '共享中继密钥（frp Token）校验失败，请检查密钥' }
  }
  if (/proxy \[.*\] already exists/i.test(s)) {
    return { state: 'error', code: 'name_exists', reason: '代理名称已被占用，请更换设备标识名' }
  }
  if (/login to server failed|connection refused|i\/o timeout|no such host/i.test(s)) {
    return { state: 'reconnecting', code: 'net_err', reason: '连接中继服务器失败（网络不通或被代理拦截），正在重试' }
  }
  return null
}

function buildSanList(config) {
  const entries = new Set(['IP:127.0.0.1', 'DNS:localhost'])
  for (const host of [config.serverAddr, config.customDomain]) {
    if (!host) continue
    const bare = host.replace(/^\[|\]$/g, '')
    entries.add(isIpLiteral(bare) ? `IP:${bare}` : `DNS:${bare}`)
  }
  const lanIp = detectLanIpv4()
  if (lanIp) entries.add(`IP:${lanIp}`)
  return [...entries].sort()
}

export async function ensureTlsMaterial(dataDir, config) {
  if (config.customCertFile && config.customKeyFile) {
    const [cert, key] = await Promise.all([
      readFile(config.customCertFile, 'utf8'),
      readFile(config.customKeyFile, 'utf8'),
    ])
    const leafFingerprint = createHash('sha256').update(cert).digest('hex').slice(0, 16)
    return {
      cert,
      key,
      caCert: '',
      custom: true,
      leafFingerprint,
      caFingerprint: '',
      sanList: [],
    }
  }

  const tlsDir = join(dataDir, 'tls')
  await mkdir(tlsDir, { recursive: true, mode: 0o700 })
  const caKeyPath = join(tlsDir, 'ca.key')
  const caCertPath = join(tlsDir, 'ca.crt')
  const serverKeyPath = join(tlsDir, 'server.key')
  const serverCertPath = join(tlsDir, 'server.crt')
  const metaPath = join(tlsDir, 'meta.json')
  const openssl = findOpensslBinary()

  // 1. Ensure persistent local Root CA
  if (!existsSync(caKeyPath) || !existsSync(caCertPath)) {
    const caConfPath = join(tlsDir, 'ca.cnf')
    await writeFile(
      caConfPath,
      `[req]
distinguished_name = dn
x509_extensions = v3_ca
prompt = no

[dn]
CN = Siling Local Relay CA
O = Siling Local Host

[v3_ca]
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always,issuer
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, digitalSignature, cRLSign, keyCertSign
`,
      { encoding: 'utf8', mode: 0o600 },
    )
    await execFileAsync(openssl, [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '3650',
      '-sha256',
      '-keyout',
      caKeyPath,
      '-out',
      caCertPath,
      '-config',
      caConfPath,
    ])
    await chmod(caKeyPath, 0o600)
    await chmod(caCertPath, 0o644)
    await rm(caConfPath, { force: true })
  }

  // 2. Ensure leaf server certificate matching current SANs (730 days < Apple's 825-day limit)
  const sanList = buildSanList(config)
  const sanKey = sanList.join(',')
  let prevMeta = null
  try {
    prevMeta = JSON.parse(await readFile(metaPath, 'utf8'))
  } catch {}

  const leafExpired =
    !prevMeta?.issuedAt || Date.now() - Number(prevMeta.issuedAt) > 600 * 24 * 60 * 60 * 1000
  if (!existsSync(serverKeyPath) || !existsSync(serverCertPath) || prevMeta?.sanKey !== sanKey || leafExpired) {
    const cn = config.customDomain || config.serverAddr || '127.0.0.1'
    const csrPath = join(tlsDir, 'server.csr')
    const extPath = join(tlsDir, 'server-ext.cnf')
    const serialPath = join(tlsDir, 'ca.srl')
    await writeFile(
      extPath,
      `basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = ${sanKey}
`,
      { encoding: 'utf8', mode: 0o600 },
    )
    await execFileAsync(openssl, [
      'req',
      '-new',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      `/CN=${cn}/O=Siling Local Host`,
      '-keyout',
      serverKeyPath,
      '-out',
      csrPath,
    ])
    await execFileAsync(openssl, [
      'x509',
      '-req',
      '-in',
      csrPath,
      '-CA',
      caCertPath,
      '-CAkey',
      caKeyPath,
      '-CAcreateserial',
      '-CAserial',
      serialPath,
      '-out',
      serverCertPath,
      '-days',
      '730',
      '-sha256',
      '-extfile',
      extPath,
    ])
    await chmod(serverKeyPath, 0o600)
    await chmod(serverCertPath, 0o644)
    await rm(csrPath, { force: true })
    await rm(extPath, { force: true })
    await writeFile(
      metaPath,
      JSON.stringify({ sanKey, sanList, issuedAt: Date.now() }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    )
  }

  const [cert, key, caCert] = await Promise.all([
    readFile(serverCertPath, 'utf8'),
    readFile(serverKeyPath, 'utf8'),
    readFile(caCertPath, 'utf8'),
  ])
  const mobileConfigPath = join(tlsDir, 'siling-local-ca.mobileconfig')
  await writeFile(mobileConfigPath, buildMobileConfigXml(caCert), { encoding: 'utf8', mode: 0o644 })

  return {
    cert,
    key,
    caCert,
    custom: false,
    caCertPath,
    mobileConfigPath,
    sanList,
    caFingerprint: createHash('sha256').update(caCert).digest('hex').slice(0, 16),
    leafFingerprint: createHash('sha256').update(cert).digest('hex').slice(0, 16),
  }
}

export class LocalTlsGateway {
  constructor({ upstreamHost = '127.0.0.1', upstreamPort = 3081, tlsPort = 3089, tlsMaterial }) {
    this.upstreamHost = upstreamHost
    this.upstreamPort = Number(upstreamPort)
    this.requestedPort = Number(tlsPort)
    this.tlsMaterial = tlsMaterial
    this.server = null
    this.boundPort = 0
    this.activeSockets = new Set()
  }

  async start() {
    if (this.server) return this.boundPort
    const { cert, key, caCert } = this.tlsMaterial
    const mobileConfigXml = caCert ? buildMobileConfigXml(caCert) : ''

    const server = https.createServer({ cert, key }, (req, res) => {
      const reqUrl = String(req.url || '/')
      // Public CA profile download endpoints (never exposes any private key or token)
      if (reqUrl === `${CA_DOWNLOAD_PREFIX}siling-local-ca.mobileconfig` && mobileConfigXml) {
        res.writeHead(200, {
          'content-type': 'application/x-apple-aspen-config; charset=utf-8',
          'content-disposition': 'attachment; filename="siling-local-ca.mobileconfig"',
          'cache-control': 'no-store',
        })
        res.end(mobileConfigXml)
        return
      }
      if (reqUrl === `${CA_DOWNLOAD_PREFIX}siling-local-ca.crt` && caCert) {
        res.writeHead(200, {
          'content-type': 'application/x-x509-ca-cert',
          'content-disposition': 'attachment; filename="siling-local-ca.crt"',
          'cache-control': 'no-store',
        })
        res.end(caCert)
        return
      }

      const headers = { ...req.headers }
      // Preserve browser-visible Host & Origin verbatim for DSH's `--trusted-host` gate
      delete headers['proxy-connection']
      if (!headers['x-forwarded-proto']) headers['x-forwarded-proto'] = 'https'

      req.socket?.setNoDelay?.(true)
      res.setTimeout?.(0)

      const upstreamReq = http.request(
        {
          hostname: this.upstreamHost,
          port: this.upstreamPort,
          method: req.method,
          path: reqUrl,
          headers,
        },
        (upstreamRes) => {
          const outHeaders = { ...upstreamRes.headers }
          if (outHeaders['set-cookie'] !== undefined) {
            outHeaders['set-cookie'] = appendSecureToSetCookie(outHeaders['set-cookie'])
          }
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.statusMessage, outHeaders)
          res.flushHeaders?.()
          upstreamRes.pipe(res)
        },
      )

      upstreamReq.setTimeout(0)
      upstreamReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        }
        res.end(`Siling upstream unavailable: ${err?.message || err}\n`)
      })

      res.on('close', () => {
        if (!res.writableEnded && !upstreamReq.destroyed) upstreamReq.destroy()
      })
      req.pipe(upstreamReq)
    })

    server.on('connection', (socket) => {
      socket.setNoDelay(true)
      this.activeSockets.add(socket)
      socket.once('close', () => this.activeSockets.delete(socket))
    })

    server.on('upgrade', (req, clientSocket, head) => {
      clientSocket.setNoDelay(true)
      const upstreamSocket = net.connect({
        host: this.upstreamHost,
        port: this.upstreamPort,
      })
      upstreamSocket.setNoDelay(true)

      const closeBoth = () => {
        if (!clientSocket.destroyed) clientSocket.destroy()
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      }
      clientSocket.on('error', closeBoth)
      upstreamSocket.on('error', closeBoth)
      clientSocket.on('close', () => {
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      })
      upstreamSocket.on('close', () => {
        if (!clientSocket.destroyed) clientSocket.destroy()
      })

      upstreamSocket.once('connect', () => {
        const rawLines = [`${req.method || 'GET'} ${req.url || '/'} HTTP/${req.httpVersion || '1.1'}`]
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i]
          const v = req.rawHeaders[i + 1]
          if (k.toLowerCase() === 'proxy-connection') continue
          rawLines.push(`${k}: ${v}`)
        }
        rawLines.push('', '')
        upstreamSocket.write(rawLines.join('\r\n'))
        if (head && head.length > 0) upstreamSocket.write(head)
        upstreamSocket.pipe(clientSocket)
        clientSocket.pipe(upstreamSocket)
      })
    })

    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.requestedPort, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const addr = server.address()
    this.server = server
    this.boundPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort
    return this.boundPort
  }

  async stop() {
    const server = this.server
    this.server = null
    this.boundPort = 0
    for (const socket of this.activeSockets) {
      try {
        socket.destroy()
      } catch {}
    }
    this.activeSockets.clear()
    if (!server) return
    await new Promise((resolve) => {
      server.close(() => resolve())
    })
  }
}

export class RemoteRelayManager {
  constructor({
    dataDir = '',
    dshHome = process.env.DSH_HOME || '',
    defaultCwd = process.cwd(),
    upstreamHost = '127.0.0.1',
    upstreamPort = detectUpstreamPort(),
    argv = process.argv,
    spawnImpl = spawn,
    onStateChange = null,
  } = {}) {
    this.dataDir = dataDir || resolveRelayDataDir({ dshHome, defaultCwd })
    this.configFile = join(this.dataDir, 'config.json')
    this.frpcConfigFile = join(this.dataDir, 'frpc.toml')
    this.frpcLogFile = join(this.dataDir, 'frpc.log')
    this.upstreamHost = upstreamHost
    this.upstreamPort = Number(upstreamPort) || 3081
    this.argv = Array.isArray(argv) ? argv : []
    this.spawnImpl = spawnImpl
    this.onStateChange = typeof onStateChange === 'function' ? onStateChange : null

    this.config = { ...DEFAULT_CONFIG }
    this.gateway = null
    this.tlsMaterial = null
    this.frpcProc = null
    this.restartTimer = null
    this.restartAttempts = 0
    this.disposed = false

    this.state = 'stopped' // stopped | starting | connected | reconnecting | error
    this.lastError = ''
    this.lastErrorCode = ''
    this.recentLogs = []
    this.startedAt = 0
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    await this.loadConfig()
    if (this.config.enabled && this.config.autoStart && this.config.serverAddr && this.config.authToken) {
      await this.start().catch((err) => {
        this._setState('error', err?.message || String(err), 'start_failed')
      })
    }
    return this.getStatus()
  }

  async loadConfig() {
    try {
      const raw = JSON.parse(await readFile(this.configFile, 'utf8'))
      this.config = normalizeRelayConfig(raw)
    } catch {
      this.config = { ...DEFAULT_CONFIG }
    }
    return this.config
  }

  async saveConfig(patch = {}, { restartIfRunning = true } = {}) {
    const prevRunning = this.isActive()
    const next = normalizeRelayConfig(patch, this.config)
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    const tmp = `${this.configFile}.${randomUUID().slice(0, 8)}.tmp`
    await writeFile(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    await chmod(tmp, 0o600)
    await rename(tmp, this.configFile)
    this.config = next

    if (restartIfRunning) {
      if (next.enabled && next.serverAddr && next.authToken && (prevRunning || patch.enabled === true)) {
        await this.stop()
        await this.start()
      } else if (patch.enabled === false && prevRunning) {
        await this.stop()
      }
    }
    return this.getStatus()
  }

  isActive() {
    return Boolean(this.gateway || this.frpcProc)
  }

  _appendLog(line) {
    const clean = String(line || '').trim()
    if (!clean) return
    this.recentLogs.push(clean)
    if (this.recentLogs.length > 40) {
      this.recentLogs.splice(0, this.recentLogs.length - 40)
    }
  }

  _setState(nextState, errorMsg = '', errorCode = '') {
    this.state = nextState
    this.lastError = errorMsg
    this.lastErrorCode = errorCode
    if (this.onStateChange) {
      try {
        this.onStateChange(this.getStatus())
      } catch {}
    }
  }

  async start() {
    if (this.disposed) throw new Error('RemoteRelayManager 已释放')
    if (!this.config.serverAddr) throw new Error('请先填写公网中继服务器地址（serverAddr）')
    if (!this.config.authToken) throw new Error('请先填写共享中继密钥（frp Token）')

    const frpcBin = findFrpcBinary(this.config.frpcPath)
    if (!frpcBin) {
      throw new Error('未找到 frpc 可执行文件，请先安装 frpc（例如 brew install frpc）或在设置中指定路径')
    }

    await this.stop({ keepEnabledFlag: true })
    this._setState('starting', '', '')
    this.restartAttempts = 0

    // 1. Ensure TLS certificates & local HTTPS reverse proxy gateway
    this.tlsMaterial = await ensureTlsMaterial(this.dataDir, this.config)
    const gw = new LocalTlsGateway({
      upstreamHost: this.upstreamHost,
      upstreamPort: this.upstreamPort,
      tlsPort: this.config.tlsPort,
      tlsMaterial: this.tlsMaterial,
    })
    const boundTlsPort = await gw.start()
    this.gateway = gw

    // 2. Write frpc.toml (0600)
    const proxyName = `siling-${this.config.clientName}-${this.config.remotePort}`
    const toml = [
      `serverAddr = "${this.config.serverAddr}"`,
      `serverPort = ${this.config.serverPort}`,
      '',
      'auth.method = "token"',
      `auth.token = "${this.config.authToken}"`,
      '',
      `log.to = "${this.frpcLogFile}"`,
      'log.level = "info"',
      'log.maxDays = 3',
      '',
      '[[proxies]]',
      `name = "${proxyName}"`,
      'type = "tcp"',
      'localIP = "127.0.0.1"',
      `localPort = ${boundTlsPort}`,
      `remotePort = ${this.config.remotePort}`,
      '',
    ].join('\n')
    await writeFile(this.frpcConfigFile, toml, { encoding: 'utf8', mode: 0o600 })
    await chmod(this.frpcConfigFile, 0o600)
    await writeFile(this.frpcLogFile, '', { encoding: 'utf8', mode: 0o600 })
    await chmod(this.frpcLogFile, 0o600)

    this.startedAt = Date.now()
    this._spawnFrpc(frpcBin)

    // Persist enabled=true when started manually
    if (!this.config.enabled) {
      await this.saveConfig({ enabled: true }, { restartIfRunning: false })
    }

    // Wait up to 6s for frpc registration signal
    const deadline = Date.now() + 6000
    while (Date.now() < deadline && !this.disposed) {
      if (this.state === 'connected' || this.state === 'error') break
      try {
        const logText = await readFile(this.frpcLogFile, 'utf8')
        const parsed = classifyFrpcLog(logText)
        if (parsed) {
          this._setState(parsed.state, parsed.reason || '', parsed.code || '')
          if (parsed.state === 'connected' || parsed.state === 'error') break
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250))
    }

    if (this.state === 'error' && this.lastErrorCode && ['port_used', 'port_not_allowed', 'bad_token', 'name_exists'].includes(this.lastErrorCode)) {
      await this._stopFrpcOnly()
    }

    return this.getStatus()
  }

  _spawnFrpc(frpcBin) {
    if (this.disposed) return
    const child = this.spawnImpl(frpcBin, ['-c', this.frpcConfigFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.frpcProc = child

    const onChunk = (buf) => {
      const text = String(buf || '')
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue
        this._appendLog(line)
        const parsed = classifyFrpcLog(line)
        if (parsed) {
          if (parsed.state === 'connected') this.restartAttempts = 0
          this._setState(parsed.state, parsed.reason || '', parsed.code || '')
        }
      }
    }
    child.stdout?.on('data', onChunk)
    child.stderr?.on('data', onChunk)

    child.once('error', (err) => {
      this._appendLog(`frpc spawn error: ${err?.message || err}`)
      if (this.frpcProc === child) this.frpcProc = null
      this._setState('error', `无法启动 frpc: ${err?.message || err}`, 'spawn_err')
    })

    child.once('exit', (code, signal) => {
      if (this.frpcProc === child) this.frpcProc = null
      if (this.disposed || this.state === 'stopped') return
      this._appendLog(`frpc exited (code=${code}, signal=${signal || 'none'})`)
      const fatalCodes = new Set(['port_used', 'port_not_allowed', 'bad_token', 'name_exists'])
      if (fatalCodes.has(this.lastErrorCode)) {
        return
      }
      // Exponential backoff reconnect when relay temporarily drops
      this.restartAttempts += 1
      const delayMs = Math.min(30_000, 2000 * 2 ** Math.min(this.restartAttempts - 1, 4))
      this._setState('reconnecting', `frpc 已断开，${Math.round(delayMs / 1000)} 秒后自动重连`, 'reconnecting')
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null
        if (!this.disposed && this.gateway) {
          this._spawnFrpc(frpcBin)
        }
      }, delayMs)
      this.restartTimer.unref?.()
    })
  }

  async _stopFrpcOnly() {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const proc = this.frpcProc
    this.frpcProc = null
    if (proc && !proc.killed) {
      await new Promise((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          resolve()
        }
        proc.once('exit', finish)
        try {
          proc.kill('SIGTERM')
        } catch {
          finish()
          return
        }
        const killTimer = setTimeout(() => {
          try {
            proc.kill('SIGKILL')
          } catch {}
          finish()
        }, 2000)
        killTimer.unref?.()
      })
    }
  }

  async stop({ keepEnabledFlag = false } = {}) {
    this._setState('stopped', '', '')
    await this._stopFrpcOnly()
    if (this.gateway) {
      await this.gateway.stop()
      this.gateway = null
    }
    if (!keepEnabledFlag && this.config.enabled) {
      await this.saveConfig({ enabled: false }, { restartIfRunning: false })
    }
    return this.getStatus()
  }

  async dispose() {
    this.disposed = true
    await this.stop({ keepEnabledFlag: true })
  }

  async getCaArtifacts() {
    if (!this.tlsMaterial) {
      this.tlsMaterial = await ensureTlsMaterial(this.dataDir, this.config)
    }
    if (this.tlsMaterial.custom || !this.tlsMaterial.caCert) {
      return { custom: true, caPem: '', mobileConfigXml: '' }
    }
    return {
      custom: false,
      caPem: this.tlsMaterial.caCert,
      mobileConfigXml: buildMobileConfigXml(this.tlsMaterial.caCert),
      caFingerprint: this.tlsMaterial.caFingerprint,
    }
  }

  async probe() {
    const tlsPort = this.gateway?.boundPort || this.config.tlsPort
    const [upstreamOk, gatewayOk, controlOk, publicOk] = await Promise.all([
      tcpProbe(this.upstreamHost, this.upstreamPort, 1500),
      this.gateway ? tcpProbe('127.0.0.1', tlsPort, 1500) : Promise.resolve(false),
      this.config.serverAddr ? tcpProbe(this.config.serverAddr, this.config.serverPort, 2500) : Promise.resolve(false),
      this.config.serverAddr && this.gateway
        ? tcpProbe(this.config.serverAddr, this.config.remotePort, 2500)
        : Promise.resolve(false),
    ])
    return {
      ...this.getStatus(),
      checks: {
        upstreamOk,
        gatewayOk,
        controlOk,
        publicOk,
      },
    }
  }

  async readTailLogs(limit = 20) {
    const out = [...this.recentLogs]
    try {
      const disk = await readFile(this.frpcLogFile, 'utf8')
      const lines = disk
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      if (lines.length > 0) return lines.slice(-limit)
    } catch {}
    return out.slice(-limit)
  }

  getStatus() {
    const frpcBin = findFrpcBinary(this.config.frpcPath)
    const publicUrl = computePublicUrl(this.config)
    const expectedTrusted = computeTrustedHosts(this.config)
    const activeTrusted = extractArgvTrustedHosts(this.argv)
    const missingTrustedHosts = expectedTrusted.filter((h) => !activeTrusted.includes(h))
    const needsHostRestart = Boolean(expectedTrusted.length > 0 && missingTrustedHosts.length > 0)
    const token = this.config.authToken || ''
    const tokenMasked = token.length > 8 ? `${token.slice(0, 4)}••••${token.slice(-4)}` : token ? '••••' : ''

    return {
      state: this.state,
      running: Boolean(this.gateway && this.frpcProc),
      gatewayPort: this.gateway?.boundPort || 0,
      upstreamPort: this.upstreamPort,
      publicUrl,
      caMobileConfigUrl: publicUrl ? `${publicUrl.replace(/\/$/, '')}${CA_DOWNLOAD_PREFIX}siling-local-ca.mobileconfig` : '',
      caCertUrl: publicUrl ? `${publicUrl.replace(/\/$/, '')}${CA_DOWNLOAD_PREFIX}siling-local-ca.crt` : '',
      frpcFound: Boolean(frpcBin),
      frpcPath: frpcBin,
      customCert: Boolean(this.config.customCertFile && this.config.customKeyFile),
      caFingerprint: this.tlsMaterial?.caFingerprint || '',
      leafFingerprint: this.tlsMaterial?.leafFingerprint || '',
      needsHostRestart,
      missingTrustedHosts,
      activeTrustedHosts: activeTrusted,
      lastError: this.lastError,
      lastErrorCode: this.lastErrorCode,
      startedAt: this.startedAt,
      recentLogs: this.recentLogs.slice(-10),
      config: {
        enabled: this.config.enabled,
        autoStart: this.config.autoStart,
        mode: this.config.mode,
        serverAddr: this.config.serverAddr,
        serverPort: this.config.serverPort,
        remotePort: this.config.remotePort,
        hasAuthToken: Boolean(token),
        authTokenMasked: tokenMasked,
        clientName: this.config.clientName,
        tlsPort: this.config.tlsPort,
        customDomain: this.config.customDomain,
        customCertFile: this.config.customCertFile,
        customKeyFile: this.config.customKeyFile,
        frpcPath: this.config.frpcPath,
      },
    }
  }
}
