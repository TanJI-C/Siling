import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import tls from 'node:tls'
import {
  LocalTlsGateway,
  RemoteRelayManager,
  appendSecureToSetCookie,
  buildMobileConfigXml,
  classifyFrpcLog,
  computePublicUrl,
  computeTrustedHosts,
  ensureTlsMaterial,
  extractArgvTrustedHosts,
  normalizeRelayConfig,
} from '../agent-hub/remote-relay.mjs'
import { registerPwaAssets } from '../workspace/shell/pwa-host.mjs'

test('relay config normalization, URLs, trusted hosts, and cookie Secure rewriting', () => {
  const cfg = normalizeRelayConfig({
    serverAddr: 'https://203.0.113.10:18444/foo',
    serverPort: 7001,
    remotePort: 18444,
    authToken: 'secret-token-123456',
    clientName: 'tanji',
    customDomain: 'siling.example.com',
  })
  assert.equal(cfg.serverAddr, '203.0.113.10')
  assert.equal(cfg.customDomain, 'siling.example.com')
  assert.equal(computePublicUrl(cfg), 'https://siling.example.com:18444/')
  assert.deepEqual(computeTrustedHosts(cfg), ['203.0.113.10', 'siling.example.com'])

  const ipOnly = normalizeRelayConfig({ serverAddr: '203.0.113.10', remotePort: 18444 })
  assert.equal(computePublicUrl(ipOnly), 'https://203.0.113.10:18444/')

  assert.deepEqual(
    extractArgvTrustedHosts(['node', 'bin.js', '--trusted-host', '203.0.113.10', '--trusted-host=siling.example.com']),
    ['203.0.113.10', 'siling.example.com'],
  )

  assert.equal(
    appendSecureToSetCookie('dsh_x=1; Path=/; HttpOnly; SameSite=Strict'),
    'dsh_x=1; Path=/; HttpOnly; SameSite=Strict; Secure',
  )
  assert.equal(
    appendSecureToSetCookie('dsh_x=1; Path=/; Secure'),
    'dsh_x=1; Path=/; Secure',
  )
  assert.deepEqual(
    appendSecureToSetCookie(['a=1; Path=/', 'b=2; Path=/; Secure']),
    ['a=1; Path=/; Secure', 'b=2; Path=/; Secure'],
  )

  assert.equal(classifyFrpcLog('[persona-tanji-18444] start proxy success')?.state, 'connected')
  assert.equal(classifyFrpcLog('port already used')?.code, 'port_used')
  assert.equal(classifyFrpcLog("token in login doesn't match")?.code, 'bad_token')
})

test('LocalTlsGateway preserves Host/Origin, adds Secure cookie, streams SSE, upgrades WS, and serves CA profile', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'siling-relay-gw-'))
  let upstream = null
  let gateway = null
  try {
    // 1. Mock upstream DSH HTTP server
    upstream = http.createServer((req, res) => {
      if (req.url === '/echo') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': ['dsh_sess=tok123; Path=/; HttpOnly; SameSite=Strict'],
        })
        res.end(
          JSON.stringify({
            host: req.headers.host,
            origin: req.headers.origin || '',
            proto: req.headers['x-forwarded-proto'] || '',
          }),
        )
        return
      }
      if (req.url === '/sse') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        })
        res.write('data: chunk1\n\n')
        setTimeout(() => {
          res.write('data: chunk2\n\n')
          res.end()
        }, 30)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    upstream.on('upgrade', (req, socket) => {
      assert.equal(req.headers.host, '203.0.113.10:18444')
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n\r\n',
      )
      socket.on('data', (chunk) => {
        socket.write(Buffer.concat([Buffer.from('echo:'), chunk]))
        socket.end()
      })
    })

    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamPort = upstream.address().port

    // 2. Generate real local CA + SAN leaf cert covering 203.0.113.10 & 127.0.0.1
    const cfg = normalizeRelayConfig({ serverAddr: '203.0.113.10', remotePort: 18444, tlsPort: 0 })
    const mat = await ensureTlsMaterial(dir, cfg)
    assert.ok(mat.caCert.includes('BEGIN CERTIFICATE'))
    assert.ok(mat.cert.includes('BEGIN CERTIFICATE'))
    const keyStat = await stat(join(dir, 'tls/server.key'))
    assert.equal(keyStat.mode & 0o777, 0o600)

    const xml = buildMobileConfigXml(mat.caCert)
    assert.ok(xml.includes('com.apple.security.root'))
    assert.ok(!xml.includes('PRIVATE KEY'))

    gateway = new LocalTlsGateway({
      upstreamHost: '127.0.0.1',
      upstreamPort,
      tlsPort: 0,
      tlsMaterial: mat,
    })
    const gwPort = await gateway.start()

    // 3. HTTPS request verified against our generated CA (`rejectUnauthorized: true`)
    const httpsReq = (path, headers = {}) =>
      new Promise((resolve, reject) => {
        const req = https.request(
          {
            hostname: '127.0.0.1',
            port: gwPort,
            path,
            method: 'GET',
            ca: mat.caCert,
            rejectUnauthorized: true,
            headers,
          },
          (res) => {
            const chunks = []
            res.on('data', (c) => chunks.push(c))
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
          },
        )
        req.on('error', reject)
        req.end()
      })

    const echoRes = await httpsReq('/echo', {
      Host: '203.0.113.10:18444',
      Origin: 'https://203.0.113.10:18444',
    })
    assert.equal(echoRes.status, 200)
    const parsed = JSON.parse(echoRes.body)
    assert.equal(parsed.host, '203.0.113.10:18444')
    assert.equal(parsed.origin, 'https://203.0.113.10:18444')
    assert.equal(parsed.proto, 'https')
    const setCookies = echoRes.headers['set-cookie']
    assert.ok(Array.isArray(setCookies) && setCookies[0].includes('; Secure'))

    // 4. SSE streaming check
    const sseRes = await httpsReq('/sse', { Host: '203.0.113.10:18444' })
    assert.equal(sseRes.status, 200)
    assert.ok(sseRes.body.includes('data: chunk1') && sseRes.body.includes('data: chunk2'))

    // 5. Public CA profile download check
    const caRes = await httpsReq('/__siling_ca__/siling-local-ca.mobileconfig')
    assert.equal(caRes.status, 200)
    assert.ok(caRes.headers['content-type'].includes('application/x-apple-aspen-config'))
    assert.ok(caRes.body.includes('Siling Local Relay CA'))

    // 6. WebSocket upgrade passthrough over TLS
    const wsReply = await new Promise((resolve, reject) => {
      const sock = tls.connect(
        { host: '127.0.0.1', port: gwPort, ca: mat.caCert, rejectUnauthorized: true },
        () => {
          sock.write(
            'GET /ws HTTP/1.1\r\n' +
              'Host: 203.0.113.10:18444\r\n' +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n\r\n',
          )
        },
      )
      let acc = ''
      let sentPing = false
      sock.on('data', (buf) => {
        acc += buf.toString('utf8')
        if (!sentPing && acc.includes('101 Switching Protocols')) {
          sentPing = true
          sock.write('ping-frame')
        }
      })
      sock.on('end', () => resolve(acc))
      sock.on('error', reject)
    })
    assert.ok(wsReply.includes('101 Switching Protocols'))
    assert.ok(wsReply.includes('echo:ping-frame'))
  } finally {
    if (gateway) await gateway.stop()
    if (upstream) await new Promise((r) => upstream.close(r))
    await rm(dir, { recursive: true, force: true })
  }
})

test('RemoteRelayManager lifecycle, token masking, needsHostRestart detection, and clean stop', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'siling-relay-mgr-'))
  try {
    let spawnedArgs = null
    let killed = false
    const fakeSpawn = (bin, args) => {
      spawnedArgs = { bin, args }
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.killed = false
      child.kill = () => {
        killed = true
        child.killed = true
        setImmediate(() => child.emit('exit', 0, 'SIGTERM'))
      }
      setTimeout(() => {
        child.stdout.emit('data', '[siling-tanji-18444] start proxy success\n')
      }, 30)
      return child
    }

    const mgr = new RemoteRelayManager({
      dataDir: dir,
      upstreamPort: 3081,
      argv: ['node', 'bin.js', '--port', '3081'],
      spawnImpl: fakeSpawn,
    })
    await mgr.init()
    const saved = await mgr.saveConfig(
      {
        serverAddr: '203.0.113.10',
        serverPort: 7001,
        remotePort: 18444,
        authToken: '1326296a66c65a981f5282da204c0500',
        clientName: 'tanji',
        tlsPort: 0,
        frpcPath: process.execPath,
      },
      { restartIfRunning: false },
    )
    assert.equal(saved.config.hasAuthToken, true)
    assert.ok(!JSON.stringify(saved).includes('1326296a66c65a981f5282da204c0500'))
    assert.equal(saved.needsHostRestart, true)
    assert.deepEqual(saved.missingTrustedHosts, ['203.0.113.10'])

    const started = await mgr.start()
    assert.equal(started.state, 'connected')
    assert.equal(started.running, true)
    assert.ok(started.gatewayPort > 0)
    assert.ok(spawnedArgs && spawnedArgs.args[0] === '-c')

    await mgr.dispose()
    assert.equal(killed, true)
    assert.equal(mgr.getStatus().state, 'stopped')

    // Verify trusted host detection when argv already includes --trusted-host
    const mgrTrusted = new RemoteRelayManager({
      dataDir: dir,
      upstreamPort: 3081,
      argv: ['node', 'bin.js', '--port', '3081', '--trusted-host', '203.0.113.10'],
      spawnImpl: fakeSpawn,
    })
    await mgrTrusted.loadConfig()
    assert.equal(mgrTrusted.getStatus().needsHostRestart, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('registerPwaAssets serves valid manifest, PNG icon, SVG icon, and service worker', async () => {
  const routes = new Map()
  const mockCtx = {
    connection: {
      fetch: {
        register(spec) {
          routes.set(spec.path, spec.fetch)
        },
      },
    },
  }
  registerPwaAssets(mockCtx)
  assert.ok(routes.has('/api/siling.pwa/manifest.webmanifest'))
  assert.ok(routes.has('/api/siling.pwa/icon.png'))
  assert.ok(routes.has('/api/siling.pwa/icon.svg'))
  assert.ok(routes.has('/api/siling.pwa/sw.js'))

  const mRes = await routes.get('/api/siling.pwa/manifest.webmanifest')()
  assert.equal(mRes.status, 200)
  const manifest = await mRes.json()
  assert.equal(manifest.short_name, 'Siling')
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.start_url, '/?workspace=agents')

  const pngRes = await routes.get('/api/siling.pwa/icon.png')()
  assert.equal(pngRes.status, 200)
  const pngBuf = Buffer.from(await pngRes.arrayBuffer())
  // Real PNG signature: 89 50 4E 47
  assert.equal(pngBuf[0], 0x89)
  assert.equal(pngBuf[1], 0x50)
  assert.equal(pngBuf[2], 0x4e)
  assert.equal(pngBuf[3], 0x47)

  const swRes = await routes.get('/api/siling.pwa/sw.js')()
  assert.equal(swRes.status, 200)
  assert.equal(swRes.headers.get('service-worker-allowed'), '/')
})
