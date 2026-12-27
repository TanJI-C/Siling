/**
 * Integrated Interactive PTY Workspace Terminal & Agent Session Command Runner Panel
 * for Unified Agent Workspace Right Inspector.
 *
 * Combines:
 * 1. `shell` — Full interactive TTY terminal powered by `@xterm/xterm` + backend `node-pty`
 *              (`terminal.pty.*` + `/api/uaw.terminal.stream` SSE), supporting BOTH local shells
 *              and remote SSH targets (`ssh -tt`) so interactive CLIs/TUIs (`cc-switch`, `vim`,
 *              `htop`, `tmux`, `claude`, `codex`, interactive prompts) work natively.
 *              Includes quick command chips, persistent session re-attach across tab switches,
 *              Cmd+C/Cmd+V copy/paste, auto-resize, dark/light theme sync, and 1-click "发给 Agent".
 * 2. `runs`  — Structured index of every `command_execution` emitted by the active Agent session,
 *              with status filters (`全部` / `失败` / `运行中`), expandable output, "终端重跑", and "发给 Agent".
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { formatDuration, shortCwd, stripAnsi, uawRpc } from './uaw-api.mjs'
import {
  extractSessionCommands,
  formatTerminalQuotePrompt,
  resolveTerminalFontFamily,
  resolveTerminalFontSize,
} from './uaw-inspector-helpers.mjs'
import {
  AlertCircleIcon,
  CheckCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  FolderIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PlayIcon,
  RotateCcwIcon,
  TerminalIcon,
  TrashIcon,
} from './uaw-icons.jsx'

const QUICK_PRESETS = [
  { label: 'git status', cmd: 'git status -sb' },
  { label: 'git diff --stat', cmd: 'git diff --stat' },
  { label: 'git log -5', cmd: 'git log -n 5 --oneline' },
  { label: 'ls -la', cmd: 'ls -la' },
]

const DARK_XTERM_BASE = {
  background: '#111318',
  foreground: '#e6edf3',
  cursorAccent: '#111318',
  selectionForeground: '#ffffff',
  black: '#1f242c',
  red: '#ff7b72',
  green: '#3fb950',
  yellow: '#d29922',
  blue: '#58a6ff',
  magenta: '#bc8cff',
  cyan: '#39c5cf',
  white: '#d0d7de',
  brightBlack: '#6e7681',
  brightRed: '#ffa198',
  brightGreen: '#56d364',
  brightYellow: '#e3b341',
  brightBlue: '#79c0ff',
  brightMagenta: '#d2a8ff',
  brightCyan: '#56d4dd',
  brightWhite: '#f0f6fc',
}

const LIGHT_XTERM_BASE = {
  background: '#fafbfc',
  foreground: '#1f2328',
  cursorAccent: '#ffffff',
  selectionForeground: '#0f1115',
  black: '#24292f',
  red: '#cf222e',
  green: '#116329',
  yellow: '#9a6700',
  blue: '#0969da',
  magenta: '#8250df',
  cyan: '#1b7c83',
  white: '#6e7781',
  brightBlack: '#57606a',
  brightRed: '#a40e26',
  brightGreen: '#1a7f37',
  brightYellow: '#bf8700',
  brightBlue: '#218bff',
  brightMagenta: '#a475f9',
  brightCyan: '#3192aa',
  brightWhite: '#8c959f',
}

function isDarkThemeActive() {
  if (typeof document === 'undefined') return false
  return (
    Boolean(document.body?.hasAttribute('data-ds-dark-theme')) ||
    document.documentElement?.getAttribute('data-theme') === 'dark'
  )
}

function isBlueAccentActive() {
  if (typeof document === 'undefined') return false
  return document.documentElement?.getAttribute('data-siling-accent') === 'blue'
}

function buildXtermTheme() {
  const dark = isDarkThemeActive()
  const blue = isBlueAccentActive()
  if (dark) {
    return {
      ...DARK_XTERM_BASE,
      cursor: blue ? '#60a5fa' : '#ff6464',
      selectionBackground: blue ? 'rgba(59, 130, 246, 0.54)' : 'rgba(255, 77, 79, 0.52)',
      selectionInactiveBackground: blue ? 'rgba(59, 130, 246, 0.30)' : 'rgba(255, 77, 79, 0.28)',
    }
  }
  return {
    ...LIGHT_XTERM_BASE,
    cursor: blue ? '#2563eb' : '#e02424',
    selectionBackground: blue ? 'rgba(37, 99, 235, 0.40)' : 'rgba(224, 36, 36, 0.40)',
    selectionInactiveBackground: blue ? 'rgba(37, 99, 235, 0.22)' : 'rgba(224, 36, 36, 0.22)',
  }
}

function readTerminalFontFamily() {
  if (typeof document === 'undefined' || !document.body) return resolveTerminalFontFamily('')
  return resolveTerminalFontFamily(document.body.style.getPropertyValue('--dsh-font-family-terminal'))
}

function readTerminalFontSize() {
  if (typeof document === 'undefined' || !document.body) return resolveTerminalFontSize('')
  return resolveTerminalFontSize(document.body.style.getPropertyValue('--dsh-terminal-font-size'))
}

export function UawTerminalPanel({
  session = null,
  cwd = '',
  targetId = 'local',
  overrideCwd = '',
  onClearOverrideCwd,
  onInsertToComposer,
  onCommandCompleted,
}) {
  const [subTab, setSubTab] = useState('shell') // 'shell' | 'runs'
  const [shellCwd, setShellCwd] = useState(overrideCwd || cwd)
  const [ptyState, setPtyState] = useState({
    status: 'idle', // 'idle' | 'connecting' | 'running' | 'exited' | 'error'
    ptyId: '',
    isRemote: false,
    targetLabel: '',
    exitCode: null,
    error: '',
  })
  const [restartNonce, setRestartNonce] = useState(0)
  const [forceNewNext, setForceNewNext] = useState(false)
  const [runsFilter, setRunsFilter] = useState('all') // 'all' | 'failed' | 'running'
  const [expandedRunId, setExpandedRunId] = useState('')
  const [copiedId, setCopiedId] = useState('')
  const [termMenuOpen, setTermMenuOpen] = useState(false)
  const termMenuRef = useRef(null)
  const termMenuBtnRef = useRef(null)

  useEffect(() => {
    setTermMenuOpen(false)
  }, [subTab, shellCwd])

  useEffect(() => {
    if (!termMenuOpen) return
    const onDown = (e) => {
      if (termMenuRef.current && !termMenuRef.current.contains(e.target)) {
        setTermMenuOpen(false)
      }
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setTermMenuOpen(false)
        termMenuBtnRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [termMenuOpen])

  const stageRef = useRef(null)
  const termRef = useRef(null)
  const fitRef = useRef(null)
  const ptyIdRef = useRef('')
  const seqRef = useRef(0)
  const inputQueueRef = useRef('')
  const flushingInputRef = useRef(false)
  const pendingCommandRef = useRef('')
  const onCommandCompletedRef = useRef(onCommandCompleted)
  onCommandCompletedRef.current = onCommandCompleted

  useEffect(() => {
    const next = overrideCwd || cwd
    if (next) setShellCwd(next)
  }, [cwd, overrideCwd])

  const sessionCommands = useMemo(() => extractSessionCommands(session), [session])
  const failedRunsCount = useMemo(() => sessionCommands.filter((c) => c.failed).length, [sessionCommands])
  const runningRunsCount = useMemo(() => sessionCommands.filter((c) => c.running).length, [sessionCommands])

  const filteredRuns = useMemo(() => {
    const reversed = [...sessionCommands].reverse()
    if (runsFilter === 'failed') return reversed.filter((c) => c.failed)
    if (runsFilter === 'running') return reversed.filter((c) => c.running)
    return reversed
  }, [sessionCommands, runsFilter])

  const flushInputQueue = useCallback(async () => {
    if (flushingInputRef.current) return
    flushingInputRef.current = true
    try {
      while (inputQueueRef.current && ptyIdRef.current) {
        const batch = inputQueueRef.current
        inputQueueRef.current = ''
        const activeId = ptyIdRef.current
        try {
          await uawRpc('terminal.pty.write', { ptyId: activeId, data: batch })
        } catch {
          break
        }
      }
    } finally {
      flushingInputRef.current = false
    }
  }, [])

  const enqueuePtyInput = useCallback(
    (data) => {
      if (!data || !ptyIdRef.current) return
      inputQueueRef.current += data
      void flushInputQueue()
    },
    [flushInputQueue],
  )

  const sendCommandToPty = useCallback(
    (rawCmd) => {
      const cmd = String(rawCmd || '').trim()
      if (!cmd) return
      if (ptyIdRef.current && ptyState.status === 'running') {
        enqueuePtyInput(`${cmd}\r`)
        termRef.current?.focus()
        onCommandCompletedRef.current?.({ command: cmd, cwd: shellCwd })
      } else {
        pendingCommandRef.current = cmd
        setSubTab('shell')
      }
    },
    [enqueuePtyInput, ptyState.status, shellCwd],
  )

  // Mount xterm.js and connect to persistent backend PTY session
  useEffect(() => {
    if (subTab !== 'shell' || !shellCwd) return undefined
    const hostEl = stageRef.current
    if (!hostEl) return undefined

    let disposed = false
    let eventSource = null
    let reconnectTimer = null
    let resizeTimer = null
    let lastCols = 0
    let lastRows = 0

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      cursorWidth: 2,
      cursorInactiveStyle: 'outline',
      fontSize: readTerminalFontSize(),
      lineHeight: 1.25,
      fontFamily: readTerminalFontFamily(),
      scrollback: 4000,
      theme: buildXtermTheme(),
      allowTransparency: false,
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(hostEl)

    term.attachCustomKeyEventHandler((ev) => {
      const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)
      const mod = isMac ? ev.metaKey : ev.ctrlKey && ev.shiftKey
      if (ev.type === 'keydown' && mod) {
        const key = String(ev.key || '').toLowerCase()
        if (key === 'c' && term.hasSelection()) {
          const sel = term.getSelection()
          if (sel) navigator.clipboard?.writeText(sel).catch(() => {})
          return false
        }
        if (key === 'v') {
          return false
        }
        if (key === 'k' && isMac) {
          term.clear()
          return false
        }
      }
      return true
    })

    termRef.current = term
    fitRef.current = fitAddon
    ptyIdRef.current = ''
    seqRef.current = 0
    inputQueueRef.current = ''

    const syncFit = (notifyServer = true) => {
      if (disposed) return { cols: 96, rows: 28 }
      try {
        fitAddon.fit()
      } catch {}
      const cols = Math.max(20, term.cols || 96)
      const rows = Math.max(5, term.rows || 28)
      if (notifyServer && ptyIdRef.current && (cols !== lastCols || rows !== lastRows)) {
        lastCols = cols
        lastRows = rows
        void uawRpc('terminal.pty.resize', { ptyId: ptyIdRef.current, cols, rows }).catch(() => {})
      }
      return { cols, rows }
    }

    const dataDisposable = term.onData((data) => {
      if (disposed) return
      enqueuePtyInput(data)
    })

    // Sync xterm color palette and terminal typography whenever Siling theme or accent changes
    const themeObserver = new MutationObserver(() => {
      if (disposed) return
      term.options.theme = buildXtermTheme()
      const nextFontFamily = readTerminalFontFamily()
      const nextFontSize = readTerminalFontSize()
      if (term.options.fontFamily !== nextFontFamily || term.options.fontSize !== nextFontSize) {
        term.options.fontFamily = nextFontFamily
        term.options.fontSize = nextFontSize
        syncFit(true)
      }
    })
    if (document.body) {
      themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'style'] })
    }
    if (document.documentElement) {
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-siling-accent', 'data-theme'],
      })
    }
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (!disposed) syncFit(true)
      }).catch(() => {})
    }

    const resizeObserver = new ResizeObserver(() => {
      if (disposed) return
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        syncFit(true)
      }, 60)
    })
    resizeObserver.observe(hostEl)

    const connectStream = (ptyId) => {
      if (disposed) return
      if (eventSource) {
        try { eventSource.close() } catch {}
        eventSource = null
      }
      const url = `api/uaw.terminal.stream?ptyId=${encodeURIComponent(ptyId)}&afterSeq=${encodeURIComponent(String(seqRef.current))}`
      const es = new EventSource(url)
      eventSource = es

      es.addEventListener('term', (ev) => {
        if (disposed) return
        let msg = null
        try {
          msg = JSON.parse(ev.data)
        } catch {
          return
        }
        if (!msg) return
        if (msg.type === 'data') {
          if (typeof msg.seq === 'number' && msg.seq > seqRef.current) {
            seqRef.current = msg.seq
          }
          if (msg.data) term.write(msg.data)
        } else if (msg.type === 'exit') {
          setPtyState((prev) => ({
            ...prev,
            status: 'exited',
            exitCode: typeof msg.exitCode === 'number' ? msg.exitCode : 0,
          }))
          try { es.close() } catch {}
          eventSource = null
        } else if (msg.type === 'error') {
          setPtyState((prev) => ({
            ...prev,
            status: 'error',
            error: msg.error || '终端流异常中断',
          }))
        }
      })

      es.onerror = () => {
        if (disposed) return
        try { es.close() } catch {}
        eventSource = null
        if (!ptyIdRef.current) return
        reconnectTimer = setTimeout(() => {
          if (!disposed && ptyIdRef.current === ptyId) {
            connectStream(ptyId)
          }
        }, 1000)
      }
    }

    const shouldForceNew = forceNewNext
    if (shouldForceNew) setForceNewNext(false)

    setPtyState({
      status: 'connecting',
      ptyId: '',
      isRemote: targetId !== 'local',
      targetLabel: '',
      exitCode: null,
      error: '',
    })

    const initialSize = syncFit(false)
    lastCols = initialSize.cols
    lastRows = initialSize.rows

    const reuseKey = `${targetId || 'local'}:${shellCwd}`
    uawRpc('terminal.pty.open', {
      targetId: targetId || 'local',
      cwd: shellCwd,
      cols: initialSize.cols,
      rows: initialSize.rows,
      reuseKey,
      forceNew: shouldForceNew,
    })
      .then((res) => {
        if (disposed) return
        const sess = res?.session
        if (!sess?.ptyId) throw new Error('未能创建终端会话')
        ptyIdRef.current = sess.ptyId
        setPtyState({
          status: sess.status === 'exited' ? 'exited' : 'running',
          ptyId: sess.ptyId,
          isRemote: Boolean(sess.isRemote),
          targetLabel: sess.targetLabel || '',
          exitCode: sess.exitCode ?? null,
          error: '',
        })
        connectStream(sess.ptyId)
        requestAnimationFrame(() => {
          if (disposed) return
          syncFit(true)
          term.focus()
          if (pendingCommandRef.current) {
            const cmd = pendingCommandRef.current
            pendingCommandRef.current = ''
            setTimeout(() => {
              if (!disposed && ptyIdRef.current === sess.ptyId) {
                enqueuePtyInput(`${cmd}\r`)
              }
            }, 120)
          }
        })
      })
      .catch((err) => {
        if (disposed) return
        setPtyState({
          status: 'error',
          ptyId: '',
          isRemote: targetId !== 'local',
          targetLabel: '',
          exitCode: null,
          error: err?.message || '无法启动交互式终端',
        })
      })

    return () => {
      disposed = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (resizeTimer) clearTimeout(resizeTimer)
      if (eventSource) {
        try { eventSource.close() } catch {}
      }
      resizeObserver.disconnect()
      themeObserver.disconnect()
      dataDisposable.dispose()
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [subTab, shellCwd, targetId, restartNonce, enqueuePtyInput])

  const handleRestartPty = useCallback(async () => {
    const oldId = ptyIdRef.current
    ptyIdRef.current = ''
    if (oldId) {
      await uawRpc('terminal.pty.close', { ptyId: oldId }).catch(() => {})
    }
    setForceNewNext(true)
    setRestartNonce((n) => n + 1)
  }, [])

  const handleClearScreen = useCallback(() => {
    termRef.current?.clear()
    termRef.current?.focus()
  }, [])

  const copyOutput = (text, id) => {
    if (!text) return
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedId(id)
        setTimeout(() => setCopiedId(''), 1400)
      })
      .catch(() => {})
  }

  const grabTerminalText = useCallback(async () => {
    const selected = termRef.current?.getSelection?.() || ''
    if (selected.trim()) return selected.trim()
    if (!ptyIdRef.current) return ''
    try {
      const snap = await uawRpc('terminal.pty.snapshot', { ptyId: ptyIdRef.current, maxLines: 80 })
      return String(snap?.text || '').trim()
    } catch {
      return ''
    }
  }, [])

  const handleCopyPty = useCallback(async () => {
    const text = await grabTerminalText()
    if (text) copyOutput(text, 'pty-copy')
  }, [grabTerminalText])

  const handleSendPtyToAgent = useCallback(async () => {
    if (!onInsertToComposer) return
    const text = await grabTerminalText()
    const snippet = formatTerminalQuotePrompt({
      command: ptyState.isRemote ? `ssh (${ptyState.targetLabel || targetId}) interactive shell` : 'interactive shell',
      cwd: shellCwd || cwd,
      exitCode: ptyState.exitCode ?? 0,
      output: text || '(终端当前无输出)',
    })
    onInsertToComposer(snippet)
  }, [onInsertToComposer, grabTerminalText, ptyState.isRemote, ptyState.targetLabel, ptyState.exitCode, targetId, shellCwd, cwd])

  const ptyRunning = ptyState.status === 'running'
  const ptyStatusLabel =
    ptyState.status === 'running'
      ? ptyState.isRemote
        ? `SSH · ${ptyState.targetLabel || targetId}`
        : ''
      : ptyState.status === 'connecting'
        ? '连接中…'
        : ptyState.status === 'exited'
          ? `已退出 (${ptyState.exitCode ?? 0})`
          : ptyState.status === 'error'
            ? '连接失败'
            : ''

  return (
    <div className="uaw-term-panel" data-uaw-terminal-panel>
      {/* Sub-view Segmented Bar */}
      <div className="uaw-term-subtabs" role="tablist" aria-label="终端视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'shell'}
          data-uaw-term-subtab="shell"
          className={'uaw-git-subtab' + (subTab === 'shell' ? ' is-active' : '')}
          onClick={() => setSubTab('shell')}
        >
          <TerminalIcon size={12} />
          <span>工作区终端</span>
          {ptyRunning && <span className="uaw-term-live-dot" title="交互式 TTY 运行中" />}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'runs'}
          data-uaw-term-subtab="runs"
          className={'uaw-git-subtab' + (subTab === 'runs' ? ' is-active' : '')}
          onClick={() => setSubTab('runs')}
        >
          <PlayIcon size={11} />
          <span>会话命令</span>
          {sessionCommands.length > 0 && (
            <span className={'uaw-git-subtab-badge uaw-tabular' + (failedRunsCount > 0 ? ' is-danger' : '')}>
              {sessionCommands.length}
            </span>
          )}
        </button>
      </div>

      {subTab === 'shell' ? (
        <div className="uaw-term-shell-body">
          {/* Working Directory & PTY Status Strip */}
          <div className="uaw-term-cwd-bar">
            <div className="uaw-term-cwd-left" title={shellCwd || cwd}>
              <FolderIcon size={12} />
              <span>{shellCwd ? shortCwd(shellCwd) : '未绑定工作区目录'}</span>
              {ptyStatusLabel && (
                <span
                  className={
                    'uaw-term-pty-pill ' +
                    (ptyState.status === 'running'
                      ? 'is-ok'
                      : ptyState.status === 'error' || ptyState.status === 'exited'
                        ? 'is-err'
                        : 'is-wait')
                  }
                >
                  {ptyStatusLabel}
                </span>
              )}
            </div>
            <div className="uaw-term-cwd-acts">
              {((overrideCwd && overrideCwd !== cwd) || (shellCwd && cwd && shellCwd !== cwd)) && (
                <button
                  type="button"
                  className="uaw-tiny-btn"
                  title={`切回项目根目录: ${cwd}`}
                  onClick={() => {
                    onClearOverrideCwd?.()
                    setShellCwd(cwd)
                  }}
                >
                  根目录
                </button>
              )}
              {shellCwd && onInsertToComposer && (
                <button
                  type="button"
                  className="uaw-tiny-btn uaw-term-preset-send"
                  disabled={!ptyState.ptyId}
                  title="将选中文本或最近终端输出发给 Agent (@terminal)"
                  onClick={() => void handleSendPtyToAgent()}
                >
                  <MessageSquareIcon size={11} />
                  <span>发给 Agent</span>
                </button>
              )}
              {shellCwd && (
                <div className="uaw-shortcuts-pop-wrap" ref={termMenuRef}>
                  <button
                    ref={termMenuBtnRef}
                    type="button"
                    className={'uaw-ghost-icon is-sm' + (termMenuOpen ? ' is-active' : '')}
                    data-uaw-term-menu=""
                    title="终端操作与快捷命令"
                    aria-label="终端操作与快捷命令"
                    aria-haspopup="menu"
                    aria-expanded={termMenuOpen}
                    onClick={() => setTermMenuOpen((v) => !v)}
                  >
                    <MoreHorizontalIcon size={13} />
                  </button>
                  {termMenuOpen && (
                    <div className="uaw-menu-pop uaw-insp-tools-pop" role="menu" aria-label="终端操作">
                      <button
                        type="button"
                        role="menuitem"
                        className="uaw-menu-item"
                        onClick={() => {
                          setTermMenuOpen(false)
                          void handleCopyPty()
                        }}
                      >
                        {copiedId === 'pty-copy' ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                        <span>{copiedId === 'pty-copy' ? '已复制输出' : '复制终端输出'}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="uaw-menu-item"
                        onClick={() => {
                          setTermMenuOpen(false)
                          handleClearScreen()
                        }}
                      >
                        <TrashIcon size={13} />
                        <span>清屏</span>
                        <span className="uaw-insp-menu-kbd">⌘K</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="uaw-menu-item"
                        onClick={() => {
                          setTermMenuOpen(false)
                          void handleRestartPty()
                        }}
                      >
                        <RotateCcwIcon size={13} />
                        <span>重启交互式终端</span>
                      </button>
                      <div className="uaw-menu-sep" />
                      <div className="uaw-menu-group-label">快捷命令</div>
                      {QUICK_PRESETS.map((p) => (
                        <button
                          key={p.cmd}
                          type="button"
                          role="menuitem"
                          className="uaw-menu-item"
                          disabled={!ptyRunning}
                          onClick={() => {
                            setTermMenuOpen(false)
                            sendCommandToPty(p.cmd)
                          }}
                        >
                          <PlayIcon size={11} />
                          <code>{p.label}</code>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Real Interactive xterm.js PTY Canvas */}
          {!shellCwd ? (
            <div className="uaw-term-transcript">
              <div className="uaw-git-empty-card">
                <TerminalIcon size={18} />
                <strong>未绑定工作目录</strong>
                <p>选择本地或远程工作目录后，将自动打开完整交互式 TTY 终端，支持 TUI 工具、彩色输出与一键发给 Agent。</p>
              </div>
            </div>
          ) : (
            <div className="uaw-term-pty-wrap">
              <div
                ref={stageRef}
                className="uaw-term-pty-stage"
                data-uaw-term-pty
                onClick={() => termRef.current?.focus()}
              />
              {ptyState.status === 'exited' && (
                <div className="uaw-term-pty-banner">
                  <span>终端进程已退出（exit {ptyState.exitCode ?? 0}）</span>
                  <button
                    type="button"
                    className="uaw-tiny-btn is-accent"
                    onClick={() => void handleRestartPty()}
                  >
                    <RotateCcwIcon size={11} />
                    <span>重新启动</span>
                  </button>
                </div>
              )}
              {ptyState.status === 'error' && (
                <div className="uaw-term-pty-banner is-error">
                  <span>{ptyState.error || '无法连接交互式 TTY 终端'}</span>
                  <button
                    type="button"
                    className="uaw-tiny-btn is-accent"
                    onClick={() => void handleRestartPty()}
                  >
                    <RotateCcwIcon size={11} />
                    <span>重试</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        /* SUB-VIEW 2: SESSION COMMAND RUNS */
        <div className="uaw-term-runs-body">
          <div className="uaw-files-mode-bar uaw-term-runs-filter">
            <button
              type="button"
              className={'uaw-files-mode-pill' + (runsFilter === 'all' ? ' is-active' : '')}
              onClick={() => setRunsFilter('all')}
            >
              全部 ({sessionCommands.length})
            </button>
            <button
              type="button"
              className={'uaw-files-mode-pill' + (runsFilter === 'failed' ? ' is-active' : '')}
              onClick={() => setRunsFilter('failed')}
            >
              仅失败 ({failedRunsCount})
            </button>
            {runningRunsCount > 0 && (
              <button
                type="button"
                className={'uaw-files-mode-pill' + (runsFilter === 'running' ? ' is-active' : '')}
                onClick={() => setRunsFilter('running')}
              >
                运行中 ({runningRunsCount})
              </button>
            )}
          </div>

          <div className="uaw-term-runs-list">
            {filteredRuns.length === 0 ? (
              <div className="uaw-git-empty-card">
                <TerminalIcon size={18} />
                <strong>{sessionCommands.length === 0 ? '当前会话暂无命令记录' : '没有符合筛选条件的命令'}</strong>
                <p>
                  {sessionCommands.length === 0
                    ? 'Agent 在对话中执行的构建、测试与 Shell 命令会自动汇总在此，便于快速排查或重跑。'
                    : '尝试切换筛选条件查看全部命令。'}
                </p>
              </div>
            ) : (
              filteredRuns.map((run) => {
                const isOpen = expandedRunId === run.id
                const cleanOut = stripAnsi(run.output || '')
                return (
                  <div
                    key={run.id}
                    className={'uaw-term-run-item' + (run.failed ? ' is-failed' : '') + (isOpen ? ' is-expanded' : '')}
                  >
                    <button
                      type="button"
                      className="uaw-term-run-head"
                      aria-expanded={isOpen}
                      onClick={() => setExpandedRunId((prev) => (prev === run.id ? '' : run.id))}
                    >
                      <span className="uaw-git-sec-chev">
                        {isOpen ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                      </span>
                      {run.running ? (
                        <span className="uaw-spin-xs" />
                      ) : run.failed ? (
                        <AlertCircleIcon size={13} className="uaw-term-ic-err" />
                      ) : (
                        <CheckCircleIcon size={13} className="uaw-term-ic-ok" />
                      )}
                      <code className="uaw-term-run-cmd" title={run.command}>
                        {run.command || '(空命令)'}
                      </code>
                      {run.exitCode !== null && (
                        <span className={'uaw-term-code-pill uaw-tabular ' + (run.failed ? 'is-err' : 'is-ok')}>
                          {run.exitCode}
                        </span>
                      )}
                    </button>

                    {isOpen && (
                      <div className="uaw-term-run-detail">
                        {run.cwd && (
                          <div className="uaw-term-run-meta">
                            <span>目录：{shortCwd(run.cwd)}</span>
                            {run.durationMs != null && <span>耗时：{formatDuration(run.durationMs)}</span>}
                          </div>
                        )}
                        {cleanOut ? (
                          <pre className="uaw-term-out">{cleanOut}</pre>
                        ) : (
                          <div className="uaw-term-empty-out">(无输出)</div>
                        )}
                        <div className="uaw-term-card-foot">
                          <button
                            type="button"
                            className="uaw-tiny-btn"
                            onClick={() => copyOutput(cleanOut || run.command, run.id)}
                          >
                            {copiedId === run.id ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                            <span>{copiedId === run.id ? '已复制' : '复制'}</span>
                          </button>
                          {shellCwd && run.command && (
                            <button
                              type="button"
                              className="uaw-tiny-btn"
                              title="在工作区交互终端中重新执行"
                              onClick={() => {
                                setSubTab('shell')
                                sendCommandToPty(run.command)
                              }}
                            >
                              <RotateCcwIcon size={11} />
                              <span>终端重跑</span>
                            </button>
                          )}
                          {onInsertToComposer && (
                            <button
                              type="button"
                              className="uaw-tiny-btn is-accent"
                              onClick={() =>
                                onInsertToComposer(
                                  formatTerminalQuotePrompt({
                                    command: run.command,
                                    cwd: run.cwd,
                                    exitCode: run.exitCode,
                                    output: cleanOut,
                                  }),
                                )
                              }
                            >
                              <MessageSquareIcon size={11} />
                              <span>发给 Agent</span>
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </div>
      )}
    </div>
  )
}
