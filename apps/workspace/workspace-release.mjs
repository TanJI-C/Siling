import { createHash, randomUUID } from 'node:crypto'
import { closeSync, linkSync, openSync, readSync, renameSync, rmSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

export const clientPath = fileURLToPath(new URL('./workspace/dist/client.js', import.meta.url))
export const stagedPath = fileURLToPath(new URL('./workspace/dist/update.js', import.meta.url))
const headerPattern = /^\/\/ siling-release ([0-9a-f]{64}) ([0-9a-f]{64}) (built|announced)\n/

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
