import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const clientPath = fileURLToPath(new URL('./workspace/dist/client.js', import.meta.url))
export const stagedPath = fileURLToPath(new URL('./workspace/dist/update.js', import.meta.url))
export const RUNNING_HOST_FILE = 'running-host.json'
const headerPattern = /^\/\/ siling-release ([0-9a-f]{64}) ([0-9a-f]{64}) (built|announced)\n/
const hashPattern = /^[0-9a-f]{64}$/

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // Inside a restricted sandbox EPERM means the process still exists.
    return err?.code === 'EPERM'
  }
}

/**
 * Record the exact host fingerprint loaded by a running workspace process inside its DSH_HOME
 * so CLI `update:notify` checks do not get fooled if a plain `npm run build` overwrites `client.js`.
 */
export function writeRunningHost(dshHome, { host, version = null, codeRoot = '', pid = process.pid } = {}) {
  if (!dshHome || !hashPattern.test(String(host || ''))) return false
  const dest = join(dshHome, RUNNING_HOST_FILE)
  const temp = `${dest}.${randomUUID()}.tmp`
  const payload = {
    host,
    version: hashPattern.test(String(version || '')) ? version : null,
    codeRoot: codeRoot ? resolve(codeRoot) : '',
    pid,
    startedAt: new Date().toISOString(),
  }
  try {
    mkdirSync(dshHome, { recursive: true })
    writeFileSync(temp, JSON.stringify(payload) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(temp, dest)
    return true
  } catch {
    rmSync(temp, { force: true })
    return false
  }
}

/**
 * Read active running-host records for `codeRoot` under `<silingHome>/data/runtime`.
 * Ignores stale records whose PID is no longer alive or belongs to a different checkout.
 */
export function findRunningHostRecords({ silingHome = '', codeRoot = '', runtimeRoot = '', checkPidAlive = isPidAlive } = {}) {
  const base = runtimeRoot || (silingHome ? join(silingHome, 'data/runtime') : '')
  if (!base) return []
  const expectedRoot = codeRoot ? resolve(codeRoot) : ''
  let entries = []
  try {
    entries = readdirSync(base, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const ent of entries) {
    if (!ent.isDirectory() || (ent.name !== 'dsh-siling' && !ent.name.startsWith('dsh-worktree-'))) continue
    const file = join(base, ent.name, 'harness', RUNNING_HOST_FILE)
    let rec = null
    try {
      rec = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    if (!rec || !hashPattern.test(String(rec.host || ''))) continue
    if (!checkPidAlive(rec.pid)) continue
    if (expectedRoot && rec.codeRoot && resolve(rec.codeRoot) !== expectedRoot) continue
    found.push({ ...rec, runtimeName: ent.name, file })
  }
  return found
}

// Keep the signal and executable in one atomically replaced file. Checking for
// an update only reads its header, including on a workspace mounted via SSH.
export function readRelease(path = clientPath) {
  let fd
  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(192)
    const length = readSync(fd, buffer, 0, buffer.length, 0)
    const match = headerPattern.exec(buffer.toString('ascii', 0, length))
    return match ? { version: match[1], host: match[2], announced: match[3] === 'announced' } : null
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Pin the staged inode before checking it. A concurrent build can replace the
// staging name without changing the bytes installed for this request.
export function activateRelease(staged, live, version) {
  const temp = `${live}.${randomUUID()}.tmp`
  linkSync(staged, temp)
  try {
    if (readRelease(temp)?.version !== version) throw new Error('待更新版本已变化，请重新检查更新。')
    if (readRelease(live)?.version !== version) renameSync(temp, live)
  } finally {
    rmSync(temp, { force: true })
  }
}

export async function writeRelease(path, output, host, { announce = false, verify } = {}) {
  const version = createHash('sha256').update(host).update(output).digest('hex')
  const previous = readRelease(path)
  if (verify !== undefined) {
    if (verify !== version || previous?.version !== verify || !previous.announced) {
      throw new Error('发布后代码或构建产物已变化，请重新发送更新信号。')
    }
    return version
  }
  if (previous?.version === version && (!announce || previous.announced)) return version

  const header = `// siling-release ${version} ${host} ${announce ? 'announced' : 'built'}\n`
  const source = `${header}(function(__SILING_WORKSPACE_BUILD__) {\n${output}\n})("${version}");\n`
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, source, { flag: 'wx' })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
  return version
}
