/**
 * Reusable JSON-RPC 2.0 Transport for NDJSON stdio processes, SSH stdio tunnels,
 * and native WebSocket endpoints (e.g. `codex app-server --listen ws://...`).
 */

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

/** Build an enriched PATH so user-local binaries (`~/.local/bin`, Homebrew) resolve reliably. */
export function enrichedEnv(extra = {}) {
  const home = homedir()
  const extraPaths = [
    join(home, '.local/bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ]
  const current = (process.env.PATH || '').split(delimiter).filter(Boolean)
  const merged = [...new Set([...extraPaths, ...current])]
  return {
    ...process.env,
    ...extra,
    PATH: merged.join(delimiter),
  }
}

/** POSIX single-quote shell escaping for remote SSH commands. */
export function shellQuote(arg) {
  const s = String(arg)
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s)) return s
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

/**
 * Shared OpenSSH multiplexing args so repeated remote commands (git.inspect,
 * remote transcript fast reads, probes, and stdio tunnels) reuse a warm socket
 * instead of paying a fresh ~1s TCP+SSH handshake every time.
 */
export function buildSshControlArgs() {
  if (process.platform === 'win32') return []
  return [
    '-o', 'ControlMaster=auto',
    '-o', 'ControlPersist=600',
    '-o', 'ControlPath=/tmp/siling-cm-%C',
  ]
}

/**
 * Spawn a local binary or an OpenSSH stdio tunnel carrying a JSON-RPC server.
 * Returns `{ child, stdin, stdout, stderr, transportInfo, kill }`.
 */
export function spawnStdioProcess({ target, command, args = [], cwd, env = {}, remoteCommand = null }) {
  const mergedEnv = enrichedEnv(env)
  if (target && target.kind === 'ssh') {
    if (!target.host || typeof target.host !== 'string') {
      throw new Error(`SSH target "${target.id || 'unknown'}" is missing host`)
    }
    const sshArgs = [
      '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      ...buildSshControlArgs(),
    ]
    if (target.port) sshArgs.push('-p', String(target.port))
    if (target.identityFile) sshArgs.push('-i', String(target.identityFile))
    const destination = target.user ? `${target.user}@${target.host}` : target.host
    const remoteCwd = cwd || target.remoteCwd || ''
    const cmdLine =
      remoteCommand ||
      [command, ...args].map(shellQuote).join(' ')
    const fullRemote = remoteCwd
      ? `export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; cd ${shellQuote(remoteCwd)} && exec ${cmdLine}`
      : `export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; exec ${cmdLine}`
    sshArgs.push(destination, fullRemote)
    const child = spawn('ssh', sshArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: mergedEnv,
    })
    return {
      child,
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      transportInfo: {
        kind: 'ssh',
        host: destination,
        command: fullRemote,
        pid: child.pid,
      },
      kill() {
        try { child.stdin?.end() } catch {}
        try { child.stdin?.destroy() } catch {}
        try { child.stdout?.destroy() } catch {}
        try { child.stderr?.destroy() } catch {}
        try { child.kill('SIGTERM') } catch {}
        try { child.unref() } catch {}
        setTimeout(() => {
          try { if (child.exitCode === null && !child.killed) child.kill('SIGKILL') } catch {}
        }, 1500).unref?.()
      },
    }
  }

  const child = spawn(command, args, {
    cwd: cwd || process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: mergedEnv,
  })
  return {
    child,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    transportInfo: {
      kind: 'local',
      command,
      args,
      cwd: cwd || process.cwd(),
      pid: child.pid,
    },
    kill() {
      try { child.stdin?.end() } catch {}
      try { child.stdin?.destroy() } catch {}
      try { child.stdout?.destroy() } catch {}
      try { child.stderr?.destroy() } catch {}
      try { child.kill('SIGTERM') } catch {}
      try { child.unref() } catch {}
      setTimeout(() => {
        try { if (child.exitCode === null && !child.killed) child.kill('SIGKILL') } catch {}
      }, 1500).unref?.()
    },
  }
}

/**
 * Bidirectional JSON-RPC 2.0 client supporting NDJSON streams and WebSockets.
 */
export class JsonRpcClient extends EventEmitter {
  constructor(options = {}) {
    super()
    this.nextId = 1
    this.pending = new Map()
    this.closed = false
    this.stderrLines = []
    this.maxStderrLines = options.maxStderrLines || 80
    this.requestHandler = null
    this.buffer = ''
    this.sendRaw = null
    this.closeUnderlying = null
    this.label = options.label || 'jsonrpc'
  }

  attachStreams(stdout, stdin, stderr = null, onClose = null) {
    this.sendRaw = (payload) => {
      if (this.closed || !stdin || stdin.destroyed || !stdin.writable) {
        throw new Error(`${this.label}: transport is closed`)
      }
      stdin.write(JSON.stringify(payload) + '\n')
    }
    this.closeUnderlying = () => {
      try { stdin?.end() } catch {}
      onClose?.()
    }

    stdout.setEncoding('utf8')
    stdout.on('data', (chunk) => this._onChunk(chunk))
    stdout.on('end', () => this._handleClose(new Error(`${this.label}: stdout ended`)))
    stdout.on('error', (err) => this._handleClose(err))
    stdin.on('error', (err) => this._handleClose(err))

    if (stderr) {
      stderr.setEncoding('utf8')
      let errBuf = ''
      stderr.on('data', (chunk) => {
        errBuf += chunk
        const lines = errBuf.split(/\r?\n/)
        errBuf = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          this.stderrLines.push(line)
          if (this.stderrLines.length > this.maxStderrLines) this.stderrLines.shift()
          this.emit('stderr', line)
        }
      })
      stderr.on('error', () => {})
    }
    return this
  }

  async connectWebSocket(url, { headers = {}, timeoutMs = 10_000 } = {}) {
    const WS = globalThis.WebSocket
    if (typeof WS !== 'function') {
      throw new Error('Global WebSocket is unavailable in this Node runtime')
    }
    const ws = Object.keys(headers).length ? new WS(url, { headers }) : new WS(url)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.close() } catch {}
        reject(new Error(`${this.label}: WebSocket connect timeout (${url})`))
      }, timeoutMs)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      ws.addEventListener('error', (ev) => {
        clearTimeout(timer)
        reject(new Error(`${this.label}: WebSocket error (${ev?.message || url})`))
      }, { once: true })
    })

    this.sendRaw = (payload) => {
      if (this.closed || ws.readyState !== 1) {
        throw new Error(`${this.label}: WebSocket is not open`)
      }
      ws.send(JSON.stringify(payload))
    }
    this.closeUnderlying = () => {
      try { ws.close() } catch {}
    }

    ws.addEventListener('message', (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')
      this._onLine(text)
    })
    ws.addEventListener('close', (ev) => {
      this._handleClose(new Error(`${this.label}: WebSocket closed (${ev.code} ${ev.reason || ''})`.trim()))
    })
    ws.addEventListener('error', (ev) => {
      this._handleClose(new Error(`${this.label}: WebSocket error (${ev?.message || 'unknown'})`))
    })
    return this
  }

  onServerRequest(handler) {
    this.requestHandler = handler
  }

  request(method, params = undefined, { timeoutMs = 30_000, signal = null } = {}) {
    if (this.closed) return Promise.reject(new Error(`${this.label}: transport closed`))
    const id = this.nextId++
    const payload = { jsonrpc: '2.0', id, method }
    if (params !== undefined) payload.params = params

    return new Promise((resolve, reject) => {
      let timer = null
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        this.pending.delete(id)
      }
      const onAbort = signal
        ? () => {
            cleanup()
            reject(new Error(`${this.label}: request "${method}" aborted`))
          }
        : null
      if (signal) {
        if (signal.aborted) {
          reject(new Error(`${this.label}: request "${method}" aborted`))
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup()
          reject(new Error(`${this.label}: request "${method}" timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        timer.unref?.()
      }
      this.pending.set(id, {
        method,
        resolve: (val) => {
          cleanup()
          resolve(val)
        },
        reject: (err) => {
          cleanup()
          reject(err)
        },
      })
      try {
        this.sendRaw(payload)
      } catch (err) {
        cleanup()
        reject(err)
      }
    })
  }

  notify(method, params = undefined) {
    if (this.closed) return
    const payload = { jsonrpc: '2.0', method }
    if (params !== undefined) payload.params = params
    try {
      this.sendRaw(payload)
    } catch {
      // Ignore notify failure on closing transport
    }
  }

  replyResult(id, result) {
    if (this.closed) return
    this.sendRaw({ jsonrpc: '2.0', id, result })
  }

  replyError(id, code, message, data = undefined) {
    if (this.closed) return
    const error = { code, message }
    if (data !== undefined) error.data = data
    this.sendRaw({ jsonrpc: '2.0', id, error })
  }

  close() {
    if (this.closed) return
    this.closed = true
    const err = new Error(`${this.label}: client closed`)
    for (const entry of this.pending.values()) entry.reject(err)
    this.pending.clear()
    try { this.closeUnderlying?.() } catch {}
    this.emit('close', err)
  }

  _onChunk(chunk) {
    this.buffer += chunk
    let idx
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '')
      this.buffer = this.buffer.slice(idx + 1)
      if (line.trim()) this._onLine(line)
    }
  }

  _onLine(line) {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      this.emit('malformed', line)
      return
    }
    if (!msg || typeof msg !== 'object') return

    // Response to an outgoing request
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      if (msg.error) {
        const err = new Error(msg.error.message || `RPC error (${msg.error.code ?? 'unknown'})`)
        err.code = msg.error.code
        err.data = msg.error.data
        waiter.reject(err)
      } else {
        waiter.resolve(msg.result)
      }
      return
    }

    // Incoming server request (requires reply)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (!this.requestHandler) {
        this.replyError(msg.id, -32601, `Unhandled server request: ${msg.method}`)
        return
      }
      Promise.resolve()
        .then(() => this.requestHandler(msg.method, msg.params, msg.id))
        .then(
          (result) => {
            if (!this.closed) this.replyResult(msg.id, result ?? {})
          },
          (err) => {
            if (!this.closed) {
              this.replyError(msg.id, err?.code ?? -32000, err?.message || String(err))
            }
          },
        )
      return
    }

    // Server notification
    if (typeof msg.method === 'string') {
      this.emit('notification', msg.method, msg.params)
    }
  }

  _handleClose(err) {
    if (this.closed) return
    this.closed = true
    for (const entry of this.pending.values()) entry.reject(err)
    this.pending.clear()
    this.emit('close', err)
  }
}
