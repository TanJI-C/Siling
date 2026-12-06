import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const VOLUME_CACHE_TTL_MS = 5000

export function parseDiskutilPlistUuid(xmlText) {
  const m = /<key>VolumeUUID<\/key>\s*<string>([^<]+)<\/string>/i.exec(String(xmlText || ''))
  return m ? m[1].trim() : ''
}

export async function sha256File(filePath) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolvePromise(hash.digest('hex')))
  })
}

export async function copyFileVerified(sourcePath, targetPath) {
  await mkdir(dirname(targetPath), { recursive: true })
  const srcStat = await stat(sourcePath)
  const srcHash = await sha256File(sourcePath)

  // If destination already exists with identical content, reuse it safely.
  const existingStat = await stat(targetPath).catch(() => null)
  if (existingStat?.isFile() && existingStat.size === srcStat.size) {
    const existingHash = await sha256File(targetPath)
    if (existingHash === srcHash) {
      return { bytes: srcStat.size, sha256: srcHash, reused: true }
    }
  }

  const tmpPath = `${targetPath}.${randomUUID().slice(0, 8)}.writing`
  try {
    await new Promise((resolvePromise, reject) => {
      const reader = createReadStream(sourcePath, { highWaterMark: 1024 * 1024 })
      const writer = createWriteStream(tmpPath, { flags: 'wx' })
      reader.on('error', reject)
      writer.on('error', reject)
      writer.on('finish', resolvePromise)
      reader.pipe(writer)
    })
    const fh = await open(tmpPath, 'r+')
    try {
      await fh.sync()
    } finally {
      await fh.close()
    }
    const dstHash = await sha256File(tmpPath)
    if (dstHash !== srcHash) {
      throw Error('外置盘写入校验失败（SHA-256 不一致），已保留本地原件')
    }
    await rename(tmpPath, targetPath)
    // Verify once more at final destination path
    const finalHash = await sha256File(targetPath)
    if (finalHash !== srcHash) {
      throw Error('外置盘目标文件二次校验失败，已保留本地原件')
    }
    return { bytes: srcStat.size, sha256: srcHash, reused: false }
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}

async function defaultProbeVolume(config) {
  if (!config || !config.mount || !config.destination) {
    return { configured: false, available: false, reason: '未配置外置盘归档路径' }
  }
  const mountPath = resolve(config.mount)
  const destPath = resolve(config.destination)

  const mountInfo = await lstat(mountPath).catch(() => null)
  if (!mountInfo || !mountInfo.isDirectory()) {
    return {
      configured: true,
      available: false,
      mount: mountPath,
      destination: destPath,
      volumeUuid: config.volume_uuid || '',
      reason: '外置盘未挂载',
    }
  }

  // On macOS verify actual mount point and exact VolumeUUID via diskutil, matching offload_storage.py
  if (process.platform === 'darwin' && config.volume_uuid) {
    try {
      const { stdout } = await execFileAsync('/usr/sbin/diskutil', ['info', '-plist', mountPath], {
        timeout: 8000,
      })
      const actualUuid = parseDiskutilPlistUuid(stdout)
      if (!actualUuid) {
        return {
          configured: true,
          available: false,
          mount: mountPath,
          destination: destPath,
          volumeUuid: config.volume_uuid,
          reason: '挂载点不是独立卷或无法读取卷 UUID',
        }
      }
      if (actualUuid !== config.volume_uuid) {
        return {
          configured: true,
          available: false,
          mount: mountPath,
          destination: destPath,
          volumeUuid: config.volume_uuid,
          reason: '检测到同名卷但 UUID 不匹配，已跳过写入',
        }
      }
    } catch {
      return {
        configured: true,
        available: false,
        mount: mountPath,
        destination: destPath,
        volumeUuid: config.volume_uuid,
        reason: '无法通过 diskutil 验证外置盘挂载状态',
      }
    }
  } else {
    const parentInfo = await stat(dirname(mountPath)).catch(() => null)
    if (parentInfo && mountInfo.dev === parentInfo.dev && config.requireMountCheck !== false) {
      return {
        configured: true,
        available: false,
        mount: mountPath,
        destination: destPath,
        volumeUuid: config.volume_uuid || '',
        reason: '目标目录不是已挂载的外置卷',
      }
    }
  }

  const realMount = await realpath(mountPath).catch(() => mountPath)
  const realDest = await realpath(destPath).catch(() => null)
  if (!realDest) {
    return {
      configured: true,
      available: false,
      mount: mountPath,
      destination: destPath,
      volumeUuid: config.volume_uuid || '',
      reason: '外置盘归档目标目录不存在',
    }
  }
  const rel = relative(realMount, realDest)
  if (rel.startsWith('..') || rel.includes(`..${sep}`)) {
    return {
      configured: true,
      available: false,
      mount: mountPath,
      destination: destPath,
      volumeUuid: config.volume_uuid || '',
      reason: '归档目标目录不在外置盘挂载路径内',
    }
  }
  const destStat = await stat(realDest).catch(() => null)
  if (!destStat?.isDirectory()) {
    return {
      configured: true,
      available: false,
      mount: mountPath,
      destination: destPath,
      volumeUuid: config.volume_uuid || '',
      reason: '归档目标路径不是有效目录',
    }
  }

  return {
    configured: true,
    available: true,
    mount: mountPath,
    volumeName: basename(mountPath),
    destination: realDest,
    volumeUuid: config.volume_uuid || '',
    reason: '',
  }
}

export class MeetingAudioStorage {
  constructor(libraryRoot, options = {}) {
    this.libraryRoot = resolve(libraryRoot)
    this.meetingsDir = resolve(options.meetingsDir || join(this.libraryRoot, 'data/runtime/meetings'))
    this.offloadConfigPath = resolve(
      options.offloadConfigPath || join(this.libraryRoot, 'data/runtime/storage-offload.json'),
    )
    this.audioArchiveSubdir = options.audioArchiveSubdir || 'data/audio-archive/meetings'
    this.probeVolumeFn = options.probeVolume || defaultProbeVolume
    this.explicitExternalConfig = options.externalConfig || null
    this._cachedStatus = null
    this._cachedAt = 0
    this._migrating = false
  }

  async readExternalConfig() {
    if (this.explicitExternalConfig) return this.explicitExternalConfig
    try {
      const raw = await readFile(this.offloadConfigPath, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && parsed.mount && parsed.destination) {
        return parsed
      }
      return null
    } catch {
      return null
    }
  }

  async getExternalStatus({ force = false } = {}) {
    const now = Date.now()
    if (!force && this._cachedStatus && now - this._cachedAt < VOLUME_CACHE_TTL_MS) {
      return this._cachedStatus
    }
    const cfg = await this.readExternalConfig()
    const status = await this.probeVolumeFn(cfg)
    this._cachedStatus = {
      ...status,
      volumeName: status.volumeName || (status.mount ? basename(status.mount) : ''),
      checkedAt: new Date(now).toISOString(),
    }
    this._cachedAt = now
    return this._cachedStatus
  }

  localAudioDir(meetingId) {
    return join(this.meetingsDir, meetingId, 'audio')
  }

  externalAudioDir(destination, meetingId) {
    return join(destination, this.audioArchiveSubdir, meetingId)
  }

  /**
   * Place an audio file according to policy:
   * - If preferExternal && external drive is mounted & verified -> write directly to external drive (SHA-256 verified).
   * - Otherwise -> save locally and mark `local_pending_offload` (when preferExternal is true) for automatic later migration.
   */
  async placeAudioFile(meetingId, sourcePath, targetFilename, { preferExternal = true, removeSource = false } = {}) {
    const safeName = basename(String(targetFilename || 'recording.m4a'))
    const extStatus = preferExternal ? await this.getExternalStatus({ force: true }) : { available: false }

    if (preferExternal && extStatus.available && extStatus.destination) {
      const externalTarget = join(this.externalAudioDir(extStatus.destination, meetingId), safeName)
      const verified = await copyFileVerified(sourcePath, externalTarget)
      if (removeSource && resolve(sourcePath) !== resolve(externalTarget)) {
        await unlink(sourcePath).catch(() => {})
      }
      return {
        filename: safeName,
        location: 'external',
        localPath: '',
        externalPath: externalTarget,
        volumeName: extStatus.volumeName || basename(extStatus.mount || ''),
        volumeUuid: extStatus.volumeUuid || '',
        bytes: verified.bytes,
        sha256: verified.sha256,
        archivedAt: new Date().toISOString(),
      }
    }

    const localTarget = join(this.localAudioDir(meetingId), safeName)
    let verified
    if (resolve(sourcePath) === resolve(localTarget)) {
      const info = await stat(localTarget)
      verified = { bytes: info.size, sha256: await sha256File(localTarget) }
    } else {
      verified = await copyFileVerified(sourcePath, localTarget)
      if (removeSource) {
        await unlink(sourcePath).catch(() => {})
      }
    }
    return {
      filename: safeName,
      location: preferExternal ? 'local_pending_offload' : 'local',
      localPath: localTarget,
      externalPath: '',
      volumeName: extStatus.volumeName || '',
      volumeUuid: extStatus.volumeUuid || '',
      bytes: verified.bytes,
      sha256: verified.sha256,
      archivedAt: null,
    }
  }

  /**
   * Resolve a readable filesystem path for an audio entry, returning offline metadata if archived on an unplugged drive.
   */
  async resolveAudioEntry(entry, { forceProbe = false } = {}) {
    if (!entry || typeof entry !== 'object') {
      return { available: false, offline: false, reason: '没有可用的录音文件' }
    }
    if (entry.localPath) {
      const st = await stat(entry.localPath).catch(() => null)
      if (st?.isFile()) {
        return {
          available: true,
          offline: false,
          location: entry.location || 'local',
          path: entry.localPath,
          bytes: st.size,
        }
      }
    }
    if (entry.externalPath) {
      const extStatus = await this.getExternalStatus({ force: forceProbe })
      if (extStatus.available) {
        const st = await stat(entry.externalPath).catch(() => null)
        if (st?.isFile()) {
          return {
            available: true,
            offline: false,
            location: 'external',
            path: entry.externalPath,
            bytes: st.size,
          }
        }
        return {
          available: false,
          offline: false,
          location: 'external',
          externalPath: entry.externalPath,
          reason: '外置盘已挂载，但未找到对应音频文件：' + entry.externalPath,
        }
      }
      const label = entry.volumeName || extStatus.volumeName || '移动硬盘'
      return {
        available: false,
        offline: true,
        location: 'external',
        externalPath: entry.externalPath,
        reason: `音频已归档至外置盘（${label}），当前未插盘；插入后即可播放或重新转写（逐字稿与纪要不受影响）`,
      }
    }
    return { available: false, offline: false, reason: '录音文件路径缺失' }
  }

  /**
   * Migrate all local audio entries of a single meeting to the external drive safely:
   * 1) Verify volume UUID & mount;
   * 2) Copy + SHA-256 verify + fsync to external drive;
   * 3) Return updated audioEntries & local paths eligible for safe deletion AFTER caller persists metadata.
   */
  async prepareMeetingMigration(meeting, { includeLocal = false, forceProbe = true } = {}) {
    const extStatus = await this.getExternalStatus({ force: forceProbe })
    if (!extStatus.available || !extStatus.destination) {
      return {
        migrated: 0,
        skipped: true,
        reason: extStatus.reason || '外置盘未挂载',
        updatedFiles: meeting.audioFiles || {},
        cleanupPaths: [],
      }
    }

    const audioFiles = meeting.audioFiles && typeof meeting.audioFiles === 'object' ? { ...meeting.audioFiles } : {}
    const cleanupPaths = []
    let migrated = 0
    let migratedBytes = 0

    for (const [key, entry] of Object.entries(audioFiles)) {
      if (!entry || !entry.localPath) continue
      const eligible = entry.location === 'local_pending_offload' || (includeLocal && entry.location === 'local')
      if (!eligible) continue
      const srcStat = await stat(entry.localPath).catch(() => null)
      if (!srcStat?.isFile()) continue

      const safeName = basename(entry.filename || entry.localPath)
      const externalTarget = join(this.externalAudioDir(extStatus.destination, meeting.id), safeName)
      const verified = await copyFileVerified(entry.localPath, externalTarget)

      cleanupPaths.push(entry.localPath)
      audioFiles[key] = {
        ...entry,
        filename: safeName,
        location: 'external',
        localPath: '',
        externalPath: externalTarget,
        volumeName: extStatus.volumeName || basename(extStatus.mount || ''),
        volumeUuid: extStatus.volumeUuid || '',
        bytes: verified.bytes,
        sha256: verified.sha256,
        archivedAt: new Date().toISOString(),
      }
      migrated += 1
      migratedBytes += verified.bytes
    }

    return {
      migrated,
      migratedBytes,
      skipped: false,
      volumeName: extStatus.volumeName || '',
      updatedFiles: audioFiles,
      cleanupPaths,
    }
  }

  /**
   * Safely remove verified local copies ONLY after the meeting metadata has been persisted on disk.
   */
  async cleanupMigratedLocalFiles(paths = []) {
    for (const p of paths) {
      if (p) {
        await unlink(p).catch(() => {})
      }
    }
  }

  /**
   * Batch migrate all meetings that have `local_pending_offload` audio and are not actively recording/transcribing.
   */
  async migrateAllPending(meetings, persistMeeting, { includeLocal = false } = {}) {
    if (this._migrating) {
      return { busy: true, migratedMeetings: 0, migratedFiles: 0, migratedBytes: 0, errors: [] }
    }
    this._migrating = true
    try {
      const extStatus = await this.getExternalStatus({ force: true })
      if (!extStatus.available) {
        return {
          busy: false,
          available: false,
          reason: extStatus.reason || '外置盘未挂载',
          migratedMeetings: 0,
          migratedFiles: 0,
          migratedBytes: 0,
          errors: [],
        }
      }

      let migratedMeetings = 0
      let migratedFiles = 0
      let migratedBytes = 0
      const errors = []

      for (const meeting of meetings) {
        if (!meeting || meeting.status === 'recording' || meeting.status === 'transcribing') continue
        const entries = Object.values(meeting.audioFiles || {})
        const hasPending = entries.some(
          (e) =>
            e?.localPath &&
            (e.location === 'local_pending_offload' || (includeLocal && e.location === 'local')),
        )
        if (!hasPending) continue
        try {
          const plan = await this.prepareMeetingMigration(meeting, { includeLocal, forceProbe: false })
          if (plan.migrated > 0) {
            await persistMeeting(meeting.id, plan.updatedFiles)
            await this.cleanupMigratedLocalFiles(plan.cleanupPaths)
            migratedMeetings += 1
            migratedFiles += plan.migrated
            migratedBytes += plan.migratedBytes
          }
        } catch (err) {
          errors.push({ meetingId: meeting.id, title: meeting.title, error: err.message })
        }
      }

      return {
        busy: false,
        available: true,
        volumeName: extStatus.volumeName,
        migratedMeetings,
        migratedFiles,
        migratedBytes,
        errors,
      }
    } finally {
      this._migrating = false
    }
  }
}
