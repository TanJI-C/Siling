import { spawn } from 'node:child_process'
import { closeSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveCodeRoot } from '../../siling-paths.mjs'
import { activateRelease, clientPath, readRelease, stagedPath, writeRunningHost } from '../../workspace-release.mjs'

function readUpdateLogHint() {
  try {
    if (!process.env.DSH_HOME) return ''
    const text = readFileSync(join(process.env.DSH_HOME, 'workspace-update.log'), 'utf8')
    if (text.includes('发布后代码或构建产物已变化')) return '发布后代码或构建产物已变化，请重新发送更新信号。'
  } catch {}
  return ''
}

// Only the local launcher supplies this command. A browser can select a
// published version, never a command, checkout, port or process to restart.
function restartWorkspace(version) {
  const args = JSON.parse(process.env.SILING_WORKSPACE_RESTART_ARGS || 'null')
  if (!args || !process.env.DSH_HOME) {
    throw new Error('此服务由其他方式启动，请用原启动方式重启工作台后再更新页面。')
  }
  const log = openSync(join(process.env.DSH_HOME, 'workspace-update.log'), 'w', 0o600)
  try {
    const [python, ...launchArgs] = args
    const child = spawn(python, [...launchArgs, '--apply-update', version, String(process.pid)], {
      detached: true, stdio: ['ignore', log, log],
    })
    child.unref()
    return child
  } finally {
    closeSync(log)
  }
}

export function registerWorkspaceUpdate(
  ctx,
  {
    live = clientPath,
    staged = stagedPath,
    restart = restartWorkspace,
    dshHome = process.env.DSH_HOME || '',
    hostHash = process.env.SILING_WORKSPACE_HOST_HASH || '',
    codeRoot = process.env.SILING_CODE_ROOT || resolveCodeRoot(import.meta.url),
  } = {},
) {
  const initialRelease = readRelease(live)
  const runningHost = /^[0-9a-f]{64}$/.test(String(hostHash || '')) ? hostHash : initialRelease?.host
  if (dshHome && runningHost) {
    writeRunningHost(dshHome, { host: runningHost, version: initialRelease?.version || null, codeRoot })
  }
  let restarting = false
  let failure = null
  const reply = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

  ctx.connection.fetch.register({
    path: '/api/siling.workspace-update',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const apply = request.method === 'POST'
        if (apply && request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return reply({ error: '需要 JSON 格式的版本号。' }, 415)
        }
        const expected = apply ? (await request.json())?.version : null
        const release = readRelease(staged)
        const version = release?.announced ? release.version : null
        const requiresRestart = Boolean(version && release.host !== runningHost)
        if (!apply) return reply({ version, requiresRestart, restarting, error: failure?.version === version ? failure.error : '' })
        if (!version || expected !== version) return reply({ error: '待更新版本已变化，请重新检查更新。' }, 409)
        if (!requiresRestart) {
          // DSH serves immutable, revisioned combos. Recompose before replying
          // so reloading the document actually downloads this build.
          activateRelease(staged, live, version)
          if (!ctx.clientModules.rebuilt('siling-workspace')) return reply({ error: '工作台前端尚未就绪。' }, 503)
          return reply({ version, restarting: false })
        }
        if (!restarting) {
          failure = null
          const child = restart(version)
          restarting = true
          const failed = (error) => { restarting = false; failure = { version, error } }
          child.once('error', () => failed('无法启动更新程序，请检查工作台启动器。'))
          child.once('exit', () => failed(readUpdateLogHint() || '工作台服务未完成切换，请检查 workspace-update.log 后重试。'))
        }
        return reply({ version, restarting: true }, 202)
      } catch (error) {
        return reply({ error: error.message }, 400)
      }
    },
  })
}
