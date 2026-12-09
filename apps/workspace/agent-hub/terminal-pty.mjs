/**
 * Persistent Interactive PTY Session Manager for Unified Agent Workspace.
 *
 * Provides real pseudo-terminal (TTY) shells for both:
 * - Local workspaces (`$SHELL -l` via `node-pty`)
 * - Remote SSH targets (`ssh -tt ... "cd <cwd>; exec ${SHELL:-/bin/bash} -l"` via `node-pty`)
 *
 * Features:
 * - True TTY (`isatty(0/1/2) === true`) so interactive CLIs/TUIs (`cc-switch`, `vim`, `htop`,
 *   `tmux`, `claude`, `codex`, `git add -p`, interactive prompts) work identically to a native terminal.
 * - Sequenced UTF-8 ring buffer (256 KB) for instant replay when switching inspector tabs or reconnecting.
 * - Plain-text rolling tail snapshot for 1-click `@terminal` ("发给 Agent") quoting.
 * - Safe lifecycle cleanup on close / exit / `AgentHub.dispose()`.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { resolveCodeRoot } from '../siling-paths.mjs'
import { enrichedEnv, shellQuote } from './jsonrpc.mjs'

const MAX_BUFFER_BYTES = 256 * 1024
const MAX_SESSIONS = 16
const DEFAULT_COLS = 96
const DEFAULT_ROWS = 28

const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\r/g

function stripAnsiText(text = '') {
  return String(text || '').replace(ANSI_ESCAPE_RE, '')
}

function clampInt(val, min, max, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function findGitMainCheckout(checkoutRoot) {
  try {
    const gitEntry = join(checkoutRoot, '.git')
    const st = statSync(gitEntry)
    if (st.isFile()) {
      const content = readFileSync(gitEntry, 'utf8')
      const m = /^gitdir:\s*(.+)$/m.exec(content)
      if (m && m[1]) {
        const gitDir = resolve(checkoutRoot, m[1].trim())
        // Linked worktree gitdir is typically <main>/.git/worktrees/<name>
        const marker = `${join('.git', 'worktrees')}`
        const idx = gitDir.indexOf(marker)
        if (idx > 0) return resolve(gitDir.slice(0, idx))
      }
    }
  } catch {}
  return checkoutRoot
}

let _cachedNodePty = undefined

/**
 * Resolve `node-pty` from either direct workspace `node_modules` or the bundled
 * `vendor/deepseek-harness` dependency tree (including linked worktree main checkouts).
 */
export function loadNodePty() {
  if (_cachedNodePty !== undefined) return _cachedNodePty
  const req = createRequire(import.meta.url)

  const candidates = ['node-pty']
  const codeRoot = resolveCodeRoot(import.meta.url)
  const mainCheckout = findGitMainCheckout(codeRoot)
  const roots = codeRoot === mainCheckout ? [codeRoot] : [codeRoot, mainCheckout]
  for (const root of roots) {
    candidates.push(
      join(root, 'vendor/deepseek-harness/node_modules/.pnpm/node_modules/node-pty'),
      join(root, 'vendor/deepseek-harness/node_modules/node-pty'),
      join(root, 'code/deepseek-harness/node_modules/.pnpm/node_modules/node-pty'),
    )
  }

  for (const spec of candidates) {
    try {
      if (spec !== 'node-pty' && !existsSync(spec)) continue
      const mod = req(spec)
      if (mod && typeof mod.spawn === 'function') {
        _cachedNodePty = mod
        return mod
      }
    } catch {}
  }

  _cachedNodePty = null
  return null
}

/**
 * Build remote shell invocation script for SSH interactive PTY sessions.
 * Preserves `~` expansion on remote hosts while safely quoting arbitrary paths.
 */
export function buildRemoteInteractiveScript(workDir = '') {
  const raw = String(workDir || '').trim()
  const execShell = 'exec "${SHELL:-/bin/bash}" -l'
  if (!raw) return execShell
  if (raw === '~') return `cd ~ 2>/dev/null || true; ${execShell}`
  if (raw.startsWith('~/')) {
    const rest = raw.slice(2)
    return `cd ~/${shellQuote(rest)} 2>/dev/null || true; ${execShell}`
  }
  return `cd ${shellQuote(raw)} 2>/dev/null || true; ${execShell}`
}

/**
 * Build spawn specification (`file`, `args`, `cwd`, `env`) for a local or SSH PTY session.
 */
export function buildPtySpawnSpec({ cwd = '', target = null, env = null } = {}) {
  const baseEnv = {
    ...(env || enrichedEnv()),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: process.env.LANG || 'en_US.UTF-8',
  }
  // Avoid leaking non-interactive / dumb terminal overrides
  delete baseEnv.CI

  if (target && target.kind === 'ssh') {
    const sshArgs = [
      '-tt',
      '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=30',
      '-o', 'ServerAliveCountMax=3',
    ]
    if (target.port) sshArgs.push('-p', String(target.port))
    if (target.identityFile) sshArgs.push('-i', String(target.identityFile))
    const dest = target.user ? `${target.user}@${target.host}` : target.host
    sshArgs.push(dest, buildRemoteInteractiveScript(cwd))
    return {
      file: 'ssh',
      args: sshArgs,
      cwd: process.cwd(),
      env: baseEnv,
      isRemote: true,
    }
  }

  let resolvedCwd = String(cwd || '').trim() || process.cwd()
  if (resolvedCwd === '~') resolvedCwd = homedir()
  else if (resolvedCwd.startsWith('~/')) resolvedCwd = join(homedir(), resolvedCwd.slice(2))
  try {
    if (!existsSync(resolvedCwd) || !statSync(resolvedCwd).isDirectory()) {
      resolvedCwd = existsSync(process.cwd()) ? process.cwd() : homedir()
    }
  } catch {
    resolvedCwd = homedir()
  }

  const shellBin = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
  return {
    file: shellBin,
    args: ['-l'],
    cwd: resolvedCwd,
    env: baseEnv,
    isRemote: false,
  }
}

export class WorkspaceTerminalManager {
  constructor({ ptyLoader = loadNodePty, maxSessions = MAX_SESSIONS, maxBufferBytes = MAX_BUFFER_BYTES } = {}) {
    this._ptyLoader = ptyLoader
    this._maxSessions = maxSessions
    this._maxBufferBytes = maxBufferBytes
    this._sessions = new Map() // ptyId -> session record
    this._disposed = false
  }

  _serialize(rec) {
    return {
      ptyId: rec.ptyId,
      targetId: rec.targetId,
      targetLabel: rec.targetLabel,
      isRemote: rec.isRemote,
      cwd: rec.cwd,
      reuseKey: rec.reuseKey,
      status: rec.status,
      exitCode: rec.exitCode,
      signal: rec.signal,
      pid: rec.pid,
      cols: rec.cols,
      rows: rec.rows,
      seq: rec.seq,
      createdAt: rec.createdAt,
      lastActivityAt: rec.lastActivityAt,
    }
  }

  _appendChunk(rec, data) {
    if (!data) return
    const bytes = Buffer.byteLength(data, 'utf8')
    rec.seq += 1
    rec.chunks.push({ seq: rec.seq, data, bytes })
    rec.bufferBytes += bytes
    rec.lastActivityAt = Date.now()

    while (rec.bufferBytes > this._maxBufferBytes && rec.chunks.length > 1) {
      const removed = rec.chunks.shift()
      rec.bufferBytes -= removed.bytes
    }

    const ev = { type: 'data', ptyId: rec.ptyId, seq: rec.seq, data }
    for (const listener of rec.listeners) {
      try {
        listener(ev)
      } catch {}
    }
  }

  _pruneIfNeeded() {
    if (this._sessions.size < this._maxSessions) return
    const all = [...this._sessions.values()].sort((a, b) => a.lastActivityAt - b.lastActivityAt)
    const exited = all.filter((s) => s.status === 'exited')
    for (const s of exited) {
      if (this._sessions.size < this._maxSessions) break
      this._sessions.delete(s.ptyId)
    }
    if (this._sessions.size >= this._maxSessions) {
      const oldest = all.find((s) => this._sessions.has(s.ptyId))
      if (oldest) this.close(oldest.ptyId)
    }
  }

  open({
    targetId = 'local',
    cwd = '',
    target = null,
    cols = DEFAULT_COLS,
    rows = DEFAULT_ROWS,
    reuseKey = '',
    forceNew = false,
  } = {}) {
    if (this._disposed) throw new Error('终端管理器已关闭')
    const safeCols = clampInt(cols, 20, 400, DEFAULT_COLS)
    const safeRows = clampInt(rows, 5, 150, DEFAULT_ROWS)
    const normalizedTargetId = String(targetId || 'local')
    const normalizedCwd = String(cwd || '').trim()
    const key = String(reuseKey || `${normalizedTargetId}:${normalizedCwd}`)

    if (!forceNew && key) {
      for (const rec of this._sessions.values()) {
        if (rec.reuseKey === key && rec.status === 'running') {
          if (rec.cols !== safeCols || rec.rows !== safeRows) {
            this.resize(rec.ptyId, safeCols, safeRows)
          }
          rec.lastActivityAt = Date.now()
          return { session: this._serialize(rec), reused: true }
        }
      }
    }

    const nodePty = this._ptyLoader()
    if (!nodePty || typeof nodePty.spawn !== 'function') {
      throw new Error('当前环境缺少 node-pty 原生模块，无法启动交互式 TTY 终端')
    }

    this._pruneIfNeeded()

    const spec = buildPtySpawnSpec({ cwd: normalizedCwd, target })
    const proc = nodePty.spawn(spec.file, spec.args, {
      name: 'xterm-256color',
      cols: safeCols,
      rows: safeRows,
      cwd: spec.cwd,
      env: spec.env,
    })

    const ptyId = `pty-${randomUUID().slice(0, 12)}`
    const now = Date.now()
    const rec = {
      ptyId,
      targetId: normalizedTargetId,
      targetLabel: target && target.kind === 'ssh' ? target.name || target.host || normalizedTargetId : 'local',
      isRemote: spec.isRemote,
      cwd: spec.isRemote ? normalizedCwd || '~' : spec.cwd,
      reuseKey: key,
      status: 'running',
      exitCode: null,
      signal: null,
      pid: typeof proc.pid === 'number' ? proc.pid : null,
      cols: safeCols,
      rows: safeRows,
      seq: 0,
      chunks: [],
      bufferBytes: 0,
      listeners: new Set(),
      proc,
      createdAt: now,
      lastActivityAt: now,
    }

    proc.onData((data) => {
      this._appendChunk(rec, typeof data === 'string' ? data : String(data || ''))
    })

    proc.onExit(({ exitCode, signal } = {}) => {
      if (rec.status === 'exited') return
      rec.status = 'exited'
      rec.exitCode = typeof exitCode === 'number' ? exitCode : 0
      rec.signal = signal ?? null
      rec.lastActivityAt = Date.now()
      const ev = {
        type: 'exit',
        ptyId: rec.ptyId,
        seq: rec.seq,
        exitCode: rec.exitCode,
        signal: rec.signal,
      }
      for (const listener of rec.listeners) {
        try {
          listener(ev)
        } catch {}
      }
    })

    this._sessions.set(ptyId, rec)
    return { session: this._serialize(rec), reused: false }
  }

  get(ptyId) {
    const rec = this._sessions.get(String(ptyId || ''))
    return rec ? this._serialize(rec) : null
  }

  list({ targetId = '', cwd = '' } = {}) {
    const out = []
    for (const rec of this._sessions.values()) {
      if (targetId && rec.targetId !== targetId) continue
      if (cwd && rec.cwd !== cwd) continue
      out.push(this._serialize(rec))
    }
    return out.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  }

  write(ptyId, data = '') {
    const rec = this._sessions.get(String(ptyId || ''))
    if (!rec) throw new Error(`终端会话不存在: ${ptyId}`)
    if (rec.status !== 'running') {
      return { ok: false, status: rec.status, exitCode: rec.exitCode }
    }
    const text = typeof data === 'string' ? data : String(data ?? '')
    if (!text) return { ok: true, status: rec.status }
    try {
      rec.proc.write(text)
      rec.lastActivityAt = Date.now()
      return { ok: true, status: rec.status }
    } catch (err) {
      return { ok: false, status: rec.status, error: err?.message || String(err) }
    }
  }

  resize(ptyId, cols, rows) {
    const rec = this._sessions.get(String(ptyId || ''))
    if (!rec) throw new Error(`终端会话不存在: ${ptyId}`)
    const safeCols = clampInt(cols, 20, 400, rec.cols)
    const safeRows = clampInt(rows, 5, 150, rec.rows)
    rec.cols = safeCols
    rec.rows = safeRows
    if (rec.status === 'running') {
      try {
        rec.proc.resize(safeCols, safeRows)
      } catch {}
    }
    return { ok: true, cols: safeCols, rows: safeRows, status: rec.status }
  }

  snapshot(ptyId, { maxLines = 120 } = {}) {
    const rec = this._sessions.get(String(ptyId || ''))
    if (!rec) throw new Error(`终端会话不存在: ${ptyId}`)
    const raw = rec.chunks.map((c) => c.data).join('')
    const clean = stripAnsiText(raw)
    const lines = clean.split('\n')
    const limit = clampInt(maxLines, 10, 500, 120)
    const tail = lines.slice(-limit).join('\n').trim()
    return {
      ptyId: rec.ptyId,
      cwd: rec.cwd,
      targetId: rec.targetId,
      status: rec.status,
      exitCode: rec.exitCode,
      text: tail,
    }
  }

  subscribe(ptyId, listener, { afterSeq = 0 } = {}) {
    const rec = this._sessions.get(String(ptyId || ''))
    if (!rec) throw new Error(`终端会话不存在: ${ptyId}`)
    const since = Number(afterSeq) || 0

    // Replay buffered output after `afterSeq`
    const replayChunks = rec.chunks.filter((c) => c.seq > since)
    if (replayChunks.length > 0) {
      const combined = replayChunks.map((c) => c.data).join('')
      const lastSeq = replayChunks[replayChunks.length - 1].seq
      listener({ type: 'data', ptyId: rec.ptyId, seq: lastSeq, data: combined, replay: true })
    }

    if (rec.status === 'exited') {
      listener({
        type: 'exit',
        ptyId: rec.ptyId,
        seq: rec.seq,
        exitCode: rec.exitCode,
        signal: rec.signal,
      })
      return () => {}
    }

    rec.listeners.add(listener)
    return () => {
      rec.listeners.delete(listener)
    }
  }

  close(ptyId) {
    const rec = this._sessions.get(String(ptyId || ''))
    if (!rec) return { ok: true, closed: false }
    this._sessions.delete(rec.ptyId)
    if (rec.status === 'running') {
      rec.status = 'exited'
      try {
        rec.proc.kill('SIGHUP')
      } catch {
        try {
          rec.proc.kill()
        } catch {}
      }
    }
    rec.listeners.clear()
    return { ok: true, closed: true, ptyId: rec.ptyId }
  }

  dispose() {
    this._disposed = true
    for (const ptyId of [...this._sessions.keys()]) {
      this.close(ptyId)
    }
    this._sessions.clear()
  }
}
