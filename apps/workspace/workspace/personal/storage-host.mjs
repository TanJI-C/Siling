import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const worker = fileURLToPath(new URL('./storage.py', import.meta.url))
const guiOps = new Set(['settings', 'scan', 'mark', 'resume', 'cancelPending', 'warning'])
const localHost = (url) => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)

export class StorageHost {
  constructor(root) {
    this.root = root
    this.path = join(root, 'data/user/personal-manager/storage/index.json')
    this.plans = new Map()
  }

  invoke(command, exclusive = false) {
    if (exclusive && this.active) throw Error('已有存储任务在执行，可先取消')
    const result = promisify(execFile)('python3', ['-I', '-B', worker, this.root], {
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'utf8',
    })
    const child = result.child
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(command))
    if (exclusive) this.active = child
    const done = result.then(({ stdout }) => {
      const output = JSON.parse(stdout)
      if (output.error) throw Error(output.error)
      return output
    }, () => {
      throw Error(child.killed ? '存储任务已取消' : '无法运行本机存储服务，请检查 Python 3 和目录权限')
    }).finally(() => {
      if (this.active === child) this.active = null
    })
    if (exclusive) this.done = done
    return done
  }

  async handle(request, session, command) {
    const origin = request.headers.get('origin')
    // The web host resolves the request target against a placeholder URL.
    // Only Host and Origin carry the actual browser authority (including remote relay).
    const host = request.headers.get('host')
    if (!host || !localHost('http://' + host) || (origin && (!localHost(origin) || new URL(origin).host !== host)) ||
        request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
      throw Error('存储管理仅供本机工作台使用')
    }
    const { op } = command
    if (op === 'view') {
      const data = await this.invoke({ op })
      for (const [token, { plan }] of this.plans) {
        if (plan.action === 'trash' && (!data.drive.online || data.drive.readonly ||
            data.drive.connection !== plan.connection)) this.plans.delete(token)
      }
      return { ...data, running: Boolean(this.active) }
    }
    if (op === 'choose') {
      if (process.platform !== 'darwin') throw Error('请填写本机目录路径')
      const { stdout } = await promisify(execFile)('/usr/bin/osascript', [
        '-e', 'try', '-e', 'return POSIX path of (choose folder with prompt "选择存储管理目录")',
        '-e', 'on error number -128', '-e', 'return ""', '-e', 'end try',
      ]).catch(() => { throw Error('无法打开系统选择器，请填写目录路径') })
      return { path: stdout.trim().replace(/\/$/, '') }
    }
    if (op === 'cancel') {
      this.plans.clear()
      this.active?.kill('SIGTERM')
      return { cancelling: true }
    }
    if (op === 'prepare') {
      const plan = await this.invoke(command)
      for (const [key, entry] of this.plans) {
        if (entry.session === session || entry.until < Date.now()) this.plans.delete(key)
      }
      const token = randomUUID()
      this.plans.set(token, { session, plan, until: Date.now() + 120000 })
      const preview = structuredClone(plan)
      if (preview.binding) delete preview.binding.marker
      return { token, ...preview }
    }
    if (op === 'confirm') {
      const entry = this.plans.get(command.token)
      this.plans.delete(command.token)
      if (!entry || entry.session !== session || entry.until < Date.now() ||
          command.action !== entry.plan.action || command.approved !== true) {
        throw Error('本次确认已失效，请重新查看清单')
      }
      this.plans.clear()
      return this.invoke({ op, plan: entry.plan }, true)
    }
    if (!guiOps.has(op)) throw Error('未知存储操作')
    if (op === 'warning' && (!existsSync(this.path) || this.active)) return { low: false }
    if (op !== 'warning') this.plans.clear()
    if (op === 'mark' && this.active) {
      this.active.kill('SIGTERM')
      await this.done.catch(() => {})
    }
    return this.invoke(command, true)
  }

  start(ctx) {
    const tick = () => {
      if (this.active || !existsSync(this.path)) return
      this.invoke({ op: 'tick' }, true).catch(() => {})
    }
    const timer = setInterval(tick, 60000)
    timer.unref()
    ctx.effect?.(() => () => {
      clearInterval(timer)
      this.active?.kill('SIGTERM')
      this.plans.clear()
    })
  }
}
