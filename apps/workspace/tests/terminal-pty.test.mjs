import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildPtySpawnSpec,
  buildRemoteInteractiveScript,
  loadNodePty,
  WorkspaceTerminalManager,
} from '../agent-hub/terminal-pty.mjs'
import {
  DEFAULT_TERMINAL_FONT_FAMILY,
  DEFAULT_TERMINAL_FONT_SIZE,
  resolveTerminalFontFamily,
  resolveTerminalFontSize,
} from '../workspace/agents/uaw-inspector-helpers.mjs'

test('buildRemoteInteractiveScript handles empty, ~, ~/path, and absolute remote paths safely', () => {
  assert.equal(buildRemoteInteractiveScript(''), 'exec "${SHELL:-/bin/bash}" -l')
  assert.equal(buildRemoteInteractiveScript('~'), 'cd ~ 2>/dev/null || true; exec "${SHELL:-/bin/bash}" -l')
  assert.equal(
    buildRemoteInteractiveScript('~/projects/UniRUA'),
    'cd ~/projects/UniRUA 2>/dev/null || true; exec "${SHELL:-/bin/bash}" -l',
  )
  assert.equal(
    buildRemoteInteractiveScript('~/my projects/Uni RUA'),
    "cd ~/'my projects/Uni RUA' 2>/dev/null || true; exec \"${SHELL:-/bin/bash}\" -l",
  )
  assert.equal(
    buildRemoteInteractiveScript('/home/user/projects/UniRUA'),
    'cd /home/user/projects/UniRUA 2>/dev/null || true; exec "${SHELL:-/bin/bash}" -l',
  )
})

test('buildPtySpawnSpec allocates forced remote TTY (-tt) for SSH targets without -T or BatchMode', () => {
  const spec = buildPtySpawnSpec({
    cwd: '/data/projects/UniRUA',
    target: {
      kind: 'ssh',
      host: 'gpu.example.com',
      user: 'researcher',
      port: 2222,
      identityFile: '~/.ssh/id_ed25519',
    },
  })
  assert.equal(spec.file, 'ssh')
  assert.equal(spec.isRemote, true)
  assert.ok(spec.args.includes('-tt'), 'must force remote pseudo-terminal with -tt')
  assert.ok(!spec.args.includes('-T'), 'must not disable PTY with -T')
  assert.ok(!spec.args.some((a) => String(a).includes('BatchMode=yes')), 'interactive SSH PTY must allow prompts')
  assert.ok(spec.args.includes('-p'))
  assert.ok(spec.args.includes('2222'))
  assert.ok(spec.args.includes('-i'))
  assert.ok(spec.args.includes('~/.ssh/id_ed25519'))
  assert.ok(spec.args.includes('researcher@gpu.example.com'))
  assert.equal(spec.env.TERM, 'xterm-256color')
})

test('WorkspaceTerminalManager spawns a real TTY shell, supports interactive I/O, resize, reuse, replay, and snapshot', async () => {
  const nodePty = loadNodePty()
  assert.ok(nodePty, 'node-pty should resolve from workspace or vendor/deepseek-harness')

  const tempDir = await mkdtemp(join(tmpdir(), 'uaw-pty-test-'))
  const mgr = new WorkspaceTerminalManager()
  try {
    const opened = mgr.open({
      targetId: 'local',
      cwd: tempDir,
      cols: 100,
      rows: 30,
      reuseKey: `local:${tempDir}`,
    })
    assert.equal(opened.reused, false)
    assert.equal(opened.session.status, 'running')
    assert.equal(opened.session.cols, 100)
    assert.equal(opened.session.rows, 30)

    const ptyId = opened.session.ptyId

    // Reuse by key returns the same live session
    const reused = mgr.open({
      targetId: 'local',
      cwd: tempDir,
      cols: 112,
      rows: 34,
      reuseKey: `local:${tempDir}`,
    })
    assert.equal(reused.reused, true)
    assert.equal(reused.session.ptyId, ptyId)
    assert.equal(reused.session.cols, 112)
    assert.equal(reused.session.rows, 34)

    let received = ''
    let lastSeq = 0
    const unsub = mgr.subscribe(ptyId, (ev) => {
      if (ev.type === 'data') {
        received += ev.data
        lastSeq = Math.max(lastSeq, ev.seq)
      }
    })

    // Run a command verifying real TTY (isatty(0/1/2) === True) and terminal size
    const markerPromise = new Promise((resolveDone, rejectDone) => {
      const deadline = setTimeout(() => rejectDone(new Error(`Timed out waiting for PTY output. Got: ${received}`)), 8000)
      const check = setInterval(() => {
        if (received.includes('PTY_ISATTY=True,True,True')) {
          clearTimeout(deadline)
          clearInterval(check)
          resolveDone()
        }
      }, 40)
    })

    mgr.write(
      ptyId,
      'python3 -c "import os; print(\'PTY_ISATTY=\' + \',\'.join(str(os.isatty(i)) for i in (0,1,2)))"\r',
    )
    await markerPromise
    unsub()

    assert.ok(lastSeq > 0)

    // Re-attaching client with afterSeq=0 gets replay of buffered output
    let replayed = ''
    const unsubReplay = mgr.subscribe(
      ptyId,
      (ev) => {
        if (ev.type === 'data' && ev.replay) replayed += ev.data
      },
      { afterSeq: 0 },
    )
    unsubReplay()
    assert.ok(replayed.includes('PTY_ISATTY=True,True,True'))

    // Snapshot returns ANSI-stripped plain text for @terminal quoting
    const snap = mgr.snapshot(ptyId)
    assert.equal(snap.ptyId, ptyId)
    assert.ok(snap.text.includes('PTY_ISATTY=True,True,True'))

    // Close cleans up session
    const closed = mgr.close(ptyId)
    assert.equal(closed.closed, true)
    assert.equal(mgr.get(ptyId), null)
  } finally {
    mgr.dispose()
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('AgentHub + unified-agent-hub endpoints serve terminal.pty.* RPCs and /api/uaw.terminal.stream SSE', async () => {
  const { apply } = await import('../agent-hub/index.mjs')
  const tempDir = await mkdtemp(join(tmpdir(), 'uaw-pty-http-'))
  const routes = new Map()
  const cleanups = []
  let providedHub = null

  const mockCtx = {
    provide(_name, value) {
      providedHub = value
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
    connection: {
      fetch: {
        register(spec) {
          routes.set(spec.path, spec)
        },
      },
    },
  }

  try {
    await apply(mockCtx, { defaultCwd: tempDir, dataDir: join(tempDir, 'uaw-data'), enableDesktopBridge: false })
    const rpc = routes.get('/api/uaw.rpc')
    const streamRoute = routes.get('/api/uaw.terminal.stream')
    assert.ok(rpc, '/api/uaw.rpc should be registered')
    assert.ok(streamRoute, '/api/uaw.terminal.stream should be registered')

    const callRpc = async (body) => {
      const res = await rpc.fetch(
        new Request('http://127.0.0.1/api/uaw.rpc', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )
      return { status: res.status, json: await res.json() }
    }

    const opened = await callRpc({
      op: 'terminal.pty.open',
      targetId: 'local',
      cwd: tempDir,
      cols: 90,
      rows: 24,
    })
    assert.equal(opened.status, 200)
    const ptyId = opened.json.session.ptyId
    assert.ok(ptyId)

    const ac = new AbortController()
    const sseRes = await streamRoute.fetch(
      new Request(`http://127.0.0.1/api/uaw.terminal.stream?ptyId=${encodeURIComponent(ptyId)}&afterSeq=0`, {
        method: 'GET',
        signal: ac.signal,
      }),
    )
    assert.equal(sseRes.status, 200)
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/)

    const writeRes = await callRpc({
      op: 'terminal.pty.write',
      ptyId,
      data: 'echo SSE_PTY_ROUNDTRIP_OK\r',
    })
    assert.equal(writeRes.status, 200)
    assert.equal(writeRes.json.ok, true)

    const reader = sseRes.body.getReader()
    const decoder = new TextDecoder()
    let sseText = ''
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && !sseText.includes('SSE_PTY_ROUNDTRIP_OK')) {
      const { value, done } = await reader.read()
      if (done) break
      sseText += decoder.decode(value, { stream: true })
    }
    ac.abort()
    try { await reader.cancel() } catch {}

    assert.ok(sseText.includes('SSE_PTY_ROUNDTRIP_OK'), `expected marker in SSE stream, got: ${sseText.slice(0, 400)}`)

    const listRes = await callRpc({ op: 'terminal.pty.list', targetId: 'local' })
    assert.equal(listRes.status, 200)
    assert.ok(listRes.json.sessions.some((s) => s.ptyId === ptyId))

    const closeRes = await callRpc({ op: 'terminal.pty.close', ptyId })
    assert.equal(closeRes.status, 200)
    assert.equal(closeRes.json.closed, true)
  } finally {
    for (const c of cleanups) {
      try { c() } catch {}
    }
    if (providedHub && !providedHub.disposed) {
      await providedHub.dispose().catch(() => {})
    }
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('resolveTerminalFontFamily returns Canvas-safe standard monospace stack without CSS var()', () => {
  const def = resolveTerminalFontFamily('')
  assert.equal(def, DEFAULT_TERMINAL_FONT_FAMILY)
  assert.doesNotMatch(def, /\bvar\s*\(/i)
  assert.ok(def.includes('ui-monospace'))
  assert.ok(def.includes('Menlo'))
  assert.ok(def.endsWith('monospace'))

  // Rejects CSS custom property values that break xterm.js Canvas measureText
  assert.equal(
    resolveTerminalFontFamily("var(--ds-font-family-code, 'SF Mono', Menlo, monospace)"),
    DEFAULT_TERMINAL_FONT_FAMILY,
  )

  // Prepends user-specified font ahead of the built-in stack
  assert.equal(
    resolveTerminalFontFamily("'JetBrains Mono', 'Fira Code'"),
    `'JetBrains Mono', 'Fira Code', ${DEFAULT_TERMINAL_FONT_FAMILY}`,
  )
})

test('resolveTerminalFontSize validates integer px range and falls back to default', () => {
  assert.equal(resolveTerminalFontSize(''), DEFAULT_TERMINAL_FONT_SIZE)
  assert.equal(resolveTerminalFontSize('14px'), 14)
  assert.equal(resolveTerminalFontSize('10'), 10)
  assert.equal(resolveTerminalFontSize('20px'), 20)
  assert.equal(resolveTerminalFontSize('9px'), DEFAULT_TERMINAL_FONT_SIZE)
  assert.equal(resolveTerminalFontSize('24px'), DEFAULT_TERMINAL_FONT_SIZE)
  assert.equal(resolveTerminalFontSize('auto'), DEFAULT_TERMINAL_FONT_SIZE)
})
