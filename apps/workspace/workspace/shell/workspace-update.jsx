import React, { useSyncExternalStore } from 'react'
import { RefreshIcon } from '../agents/uaw-icons.jsx'

const listeners = new Set()
let state = { version: null, requiresRestart: false, applying: false, error: '' }
let stopChecking

function setState(patch) {
  state = { ...state, ...patch }
  for (const listener of listeners) listener()
}

async function requestUpdate(version) {
  const response = await fetch('api/siling.workspace-update', {
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
    ...(version && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version }),
    }),
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || `更新请求失败（HTTP ${response.status}）`)
  return data
}

function startChecking() {
  let disposed = false
  let checking = false
  const check = async () => {
    if (document.hidden || checking || state.applying) return
    checking = true
    try {
      const data = await requestUpdate()
      if (disposed || state.applying) return
      const currentBuild = typeof __SILING_WORKSPACE_BUILD__ === 'string' ? __SILING_WORKSPACE_BUILD__ : ''
      const pending = Boolean(data.version) && (data.version !== currentBuild || Boolean(data.requiresRestart))
      const version = pending ? data.version : null
      if (version !== state.version || Boolean(data.requiresRestart) !== state.requiresRestart) {
        setState({ version, requiresRestart: Boolean(data.requiresRestart), error: '' })
      }
    } catch {
      // An offline tab keeps its last known release and checks again on return.
    } finally {
      checking = false
    }
  }
  void check()
  const timer = window.setInterval(check, 5000)
  document.addEventListener('visibilitychange', check)
  window.addEventListener('focus', check)
  window.addEventListener('online', check)
  return () => {
    disposed = true
    window.clearInterval(timer)
    document.removeEventListener('visibilitychange', check)
    window.removeEventListener('focus', check)
    window.removeEventListener('online', check)
  }
}

function subscribe(listener) {
  listeners.add(listener)
  if (listeners.size === 1) stopChecking = startChecking()
  return () => {
    listeners.delete(listener)
    if (!listeners.size) stopChecking()
  }
}

async function waitForRestart(version) {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 900))
    const status = await requestUpdate().catch(() => null)
    if (!status) continue
    if (status.version !== version) throw new Error('待更新版本已变化，请重新检查更新。')
    if (status.error) throw new Error(status.error)
    if (!status.requiresRestart) return
  }
  throw new Error('等待工作台服务超时，服务恢复后可以重试。')
}

async function applyUpdate() {
  const { version, applying } = state
  if (!version || applying) return
  setState({ applying: true, error: '' })
  try {
    if ((await requestUpdate(version)).restarting) {
      await waitForRestart(version)
      await requestUpdate(version)
    }
    window.dispatchEvent(new Event('siling:before-update'))
    window.location.reload()
  } catch (error) {
    setState({ applying: false, error: error.message || '更新失败，请重试。' })
  }
}

const snapshot = () => state
export function WorkspaceUpdateButton() {
  const { version, applying, requiresRestart, error } = useSyncExternalStore(subscribe, snapshot)
  if (!version) return null
  const label = applying ? (requiresRestart ? '重启更新中' : '正在更新') : error ? '重试更新' : '快速更新'
  const hint = requiresRestart
    ? '检测到新版本（含服务端改动），点击将重启工作台服务并刷新本页，运行中的任务可能中断'
    : '检测到新版本，点击将加载新版工作台并刷新本页'
  const className =
    'siling-update-button' +
    (applying ? ' is-applying' : '') +
    (error ? ' is-error' : '') +
    (requiresRestart ? ' is-restart' : '')
  return (
    <button
      type="button"
      className={className}
      data-workspace-update=""
      data-update-mode={requiresRestart ? 'restart' : 'reload'}
      aria-label={label}
      aria-busy={applying}
      disabled={applying}
      title={error || hint}
      onClick={applyUpdate}
    >
      <RefreshIcon size={13} className={applying ? 'uaw-spin-svg' : ''} />
      <span>{label}</span>
    </button>
  )
}
