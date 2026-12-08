/**
 * Integrated Workspace Terminal & Agent Session Command Runner Panel
 * for Unified Agent Workspace Right Inspector.
 *
 * Combines:
 * 1. `shell` — Interactive workspace shell anchored to `cwd` (or selected Git worktree / SSH target),
 *              with command history (↑/↓), quick preset chips, bounded output capture, and 1-click
 *              "发给 Agent" (`@terminal` feedback loop).
 * 2. `runs`  — Structured index of every `command_execution` emitted by the active Agent session,
 *              with status filters (`全部` / `失败` / `运行中`), expandable output, "重跑", and "发给 Agent".
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatDuration, shortCwd, stripAnsi, uawRpc } from './uaw-api.mjs'
import { extractSessionCommands, formatTerminalQuotePrompt } from './uaw-inspector-helpers.mjs'
import {
  AlertCircleIcon,
  CheckCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  FolderIcon,
  MessageSquareIcon,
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
  const [cmdInput, setCmdInput] = useState('')
  const [running, setRunning] = useState(false)
  const [entries, setEntries] = useState([]) // { id, command, cwd, exitCode, stdout, stderr, durationMs, truncated, timedOut, at }
  const [history, setHistory] = useState([])
  const [historyIdx, setHistoryIdx] = useState(-1)
  const [runsFilter, setRunsFilter] = useState('all') // 'all' | 'failed' | 'running'
  const [expandedRunId, setExpandedRunId] = useState('')
  const [copiedId, setCopiedId] = useState('')

  const inputRef = useRef(null)
  const outputEndRef = useRef(null)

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

  const runCommand = useCallback(
    async (rawCmd) => {
      const cmd = String(rawCmd ?? cmdInput).trim()
      if (!cmd || running) return
      const workDir = shellCwd || cwd
      if (!workDir) return

      setRunning(true)
      setCmdInput('')
      setHistory((prev) => [cmd, ...prev.filter((h) => h !== cmd)].slice(0, 40))
      setHistoryIdx(-1)

      try {
        const res = await uawRpc('terminal.exec', {
          command: cmd,
          cwd: workDir,
          targetId,
          timeoutMs: 30_000,
        })
        if (res?.nextCwd) setShellCwd(res.nextCwd)
        setEntries((prev) => [
          ...prev.slice(-29),
          {
            id: `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            command: res?.command || cmd,
            cwd: res?.cwd || workDir,
            exitCode: typeof res?.exitCode === 'number' ? res.exitCode : 0,
            stdout: stripAnsi(res?.stdout || ''),
            stderr: stripAnsi(res?.stderr || ''),
            durationMs: res?.durationMs ?? null,
            truncated: Boolean(res?.truncated),
            timedOut: Boolean(res?.timedOut),
            at: Date.now(),
          },
        ])
        onCommandCompleted?.(res)
        requestAnimationFrame(() => {
          outputEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
        })
      } catch (err) {
        setEntries((prev) => [
          ...prev.slice(-29),
          {
            id: `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            command: cmd,
            cwd: workDir,
            exitCode: 1,
            stdout: '',
            stderr: err?.message || '命令执行失败',
            durationMs: 0,
            truncated: false,
            timedOut: false,
            at: Date.now(),
          },
        ])
      } finally {
        setRunning(false)
        inputRef.current?.focus()
      }
    },
    [cmdInput, running, shellCwd, cwd, targetId, onCommandCompleted],
  )

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void runCommand()
    } else if (e.key === 'ArrowUp') {
      if (history.length === 0) return
      e.preventDefault()
      const nextIdx = Math.min(history.length - 1, historyIdx + 1)
      setHistoryIdx(nextIdx)
      setCmdInput(history[nextIdx] || '')
    } else if (e.key === 'ArrowDown') {
      if (historyIdx < 0) return
      e.preventDefault()
      const nextIdx = historyIdx - 1
      setHistoryIdx(nextIdx)
      setCmdInput(nextIdx >= 0 ? history[nextIdx] || '' : '')
    }
  }

  const copyOutput = (text, id) => {
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedId(id)
        setTimeout(() => setCopiedId(''), 1400)
      })
      .catch(() => {})
  }

  const sendToAgent = (entry) => {
    const combined = [entry.stdout, entry.stderr].filter(Boolean).join('\n').trim()
    const snippet = formatTerminalQuotePrompt({
      command: entry.command,
      cwd: entry.cwd,
      exitCode: entry.exitCode,
      output: combined,
    })
    onInsertToComposer?.(snippet)
  }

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
          {entries.length > 0 && <span className="uaw-git-subtab-badge uaw-tabular">{entries.length}</span>}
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
          {/* Working Directory Strip */}
          <div className="uaw-term-cwd-bar">
            <div className="uaw-term-cwd-left" title={shellCwd || cwd}>
              <FolderIcon size={12} />
              <span>{shellCwd ? shortCwd(shellCwd) : '未绑定工作区目录'}</span>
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
                  回到根目录
                </button>
              )}
              {entries.length > 0 && (
                <button
                  type="button"
                  className="uaw-ghost-icon is-sm"
                  title="清空终端输出"
                  aria-label="清空终端输出"
                  onClick={() => setEntries([])}
                >
                  <TrashIcon size={12} />
                </button>
              )}
            </div>
          </div>

          {/* Quick Command Presets */}
          {shellCwd && (
            <div className="uaw-term-presets" aria-label="快捷命令">
              {QUICK_PRESETS.map((p) => (
                <button
                  key={p.cmd}
                  type="button"
                  className="uaw-term-preset-chip"
                  disabled={running}
                  title={`执行: ${p.cmd}`}
                  onClick={() => void runCommand(p.cmd)}
                >
                  {p.label}
                </button>
              ))}
            </div>
          )}

          {/* Transcript Scroll Area */}
          <div className="uaw-term-transcript">
            {!shellCwd ? (
              <div className="uaw-git-empty-card">
                <TerminalIcon size={18} />
                <strong>未绑定工作目录</strong>
                <p>选择本地或远程工作目录后，可直接在此执行 Shell 命令并将结果一键发给 Agent 排查。</p>
              </div>
            ) : entries.length === 0 ? (
              <div className="uaw-term-welcome">
                <TerminalIcon size={18} />
                <strong>交互工作区终端</strong>
                <p>在当前工作区（或任意 Worktree）直接运行测试、Git 检查与诊断命令，支持 ↑/↓ 历史与一键「发给 Agent」。</p>
              </div>
            ) : (
              entries.map((entry) => {
                const ok = entry.exitCode === 0 && !entry.timedOut
                const combinedOut = [entry.stdout, entry.stderr].filter(Boolean).join('\n').trim()
                return (
                  <article
                    key={entry.id}
                    className={'uaw-term-card' + (ok ? '' : ' is-failed')}
                    data-uaw-term-entry
                  >
                    <header className="uaw-term-card-head">
                      <span className={'uaw-term-exit-dot ' + (ok ? 'is-ok' : 'is-err')} />
                      <code className="uaw-term-cmd-text" title={entry.command}>
                        $ {entry.command}
                      </code>
                      <span className={'uaw-term-code-pill uaw-tabular ' + (ok ? 'is-ok' : 'is-err')}>
                        {entry.timedOut ? 'TIMEOUT' : `exit ${entry.exitCode}`}
                      </span>
                      {entry.durationMs != null && (
                        <span className="uaw-term-dur uaw-tabular">{formatDuration(entry.durationMs)}</span>
                      )}
                    </header>

                    {combinedOut ? (
                      <pre className="uaw-term-out">
                        {entry.stdout}
                        {entry.stderr && (
                          <span className="uaw-term-stderr">
                            {entry.stdout && !entry.stdout.endsWith('\n') ? '\n' : ''}
                            {entry.stderr}
                          </span>
                        )}
                      </pre>
                    ) : (
                      <div className="uaw-term-empty-out">(无输出)</div>
                    )}

                    {entry.truncated && (
                      <div className="uaw-git-diff-trunc">输出超过 128 KB，已截断显示。</div>
                    )}

                    <footer className="uaw-term-card-foot">
                      <button
                        type="button"
                        className="uaw-tiny-btn"
                        title="复制命令输出"
                        onClick={() => copyOutput(combinedOut || entry.command, entry.id)}
                      >
                        {copiedId === entry.id ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                        <span>{copiedId === entry.id ? '已复制' : '复制'}</span>
                      </button>
                      <button
                        type="button"
                        className="uaw-tiny-btn"
                        disabled={running}
                        title="重新执行此命令"
                        onClick={() => void runCommand(entry.command)}
                      >
                        <RotateCcwIcon size={11} />
                        <span>重跑</span>
                      </button>
                      {onInsertToComposer && (
                        <button
                          type="button"
                          className="uaw-tiny-btn is-accent"
                          title="将此终端输出引用到对话输入框 (@terminal)"
                          onClick={() => sendToAgent(entry)}
                        >
                          <MessageSquareIcon size={11} />
                          <span>发给 Agent</span>
                        </button>
                      )}
                    </footer>
                  </article>
                )
              })
            )}
            <div ref={outputEndRef} />
          </div>

          {/* Sticky Bottom Command Input */}
          <form
            className="uaw-term-input-bar"
            onSubmit={(e) => {
              e.preventDefault()
              void runCommand()
            }}
          >
            <span className="uaw-term-prompt-sig">$</span>
            <input
              ref={inputRef}
              type="text"
              className="uaw-term-input"
              data-uaw-term-input
              placeholder={shellCwd ? '输入 Shell 命令后按 Enter 执行…' : '需先选择工作区目录'}
              aria-label="在工作区终端中执行命令"
              value={cmdInput}
              disabled={!shellCwd || running}
              onChange={(e) => setCmdInput(e.target.value)}
              onKeyDown={handleKeyDown}
            />
            <button
              type="submit"
              className="uaw-term-run-btn"
              disabled={!shellCwd || running || !cmdInput.trim()}
              title="执行命令"
            >
              {running ? <span className="uaw-spin-xs" /> : <PlayIcon size={12} />}
            </button>
          </form>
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
                              title="在工作区终端中重新执行"
                              onClick={() => {
                                setSubTab('shell')
                                void runCommand(run.command)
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
