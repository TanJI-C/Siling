import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { getDefaultPromptText } from '../library/prompts.mjs'
import {
  CLIP_GROUPS,
  RESEARCH_NOTE_TYPES,
  commitDestinationNote,
  readDestinationNote,
  searchDestinationNotes,
} from './clip.mjs'
import {
  DOUBAO_DEFAULT_RESOURCE_ID,
  DOUBAO_FLASH_ENDPOINT,
  compressTracksToM4a,
  detectLocalAsrEngines,
  estimateAsrCost,
  probeAudioDurationMs,
  resolveDoubaoCredentials,
  transcribeMeetingAudio,
} from './meeting-asr.mjs'
import { MeetingAudioStorage } from './meeting-storage.mjs'

export const MEETING_TARGETS = ['journal', 'notes', 'research-notes']
export const MEETING_GROUPS = CLIP_GROUPS
export const MEETING_SESSION_RE = /^siling-meeting-[a-f0-9-]{36}$/
const ALLOWED_UPLOAD_EXTS = new Set(['.m4a', '.mp3', '.wav', '.mp4', '.mov', '.webm', '.ogg', '.flac', '.aac', '.opus'])
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024 // 512 MiB

export const DEFAULT_MEETING_CONFIG = {
  engine: 'doubao-flash',
  dualTrackMode: 'energy-1x',
  trimSilence: true,
  defaultTarget: 'journal',
  defaultGroup: '专题笔记',
  preferExternalAudioArchive: true,
  autoMigrateOnMount: true,
  keepRawTracks: false,
  doubao: {
    appKey: '',
    accessKey: '',
    apiKey: '',
    resourceId: DOUBAO_DEFAULT_RESOURCE_ID,
    endpoint: DOUBAO_FLASH_ENDPOINT,
  },
  local: {
    model: 'small',
    language: 'zh',
    customCommand: '',
  },
}

const dateFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
const clockFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

function nowIso() {
  return new Date().toISOString()
}

function todayStr() {
  return dateFmt.format(new Date())
}

export function formatTimestampMs(ms) {
  const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000))
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  const pad = (n) => String(n).padStart(2, '0')
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

function sanitizeSegmentName(raw, fallback = '会议记录') {
  const clean = String(raw || '')
    .replace(/[\r\n/\\:*?"<>|\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
  return clean && !clean.startsWith('.') ? clean : fallback
}

async function atomicWriteJson(filePath, data, mode = 0o600) {
  await mkdir(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode })
    await rename(tmp, filePath)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}

async function readJsonOrNull(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'))
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

function maskSecret(val) {
  const s = String(val || '').trim()
  if (!s) return ''
  if (s.length <= 6) return '••••••'
  return `${s.slice(0, 3)}••••${s.slice(-3)}`
}

function sanitizeConfig(raw, prev = DEFAULT_MEETING_CONFIG) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const prevDoubao = prev.doubao || DEFAULT_MEETING_CONFIG.doubao
  const prevLocal = prev.local || DEFAULT_MEETING_CONFIG.local
  const srcDoubao = src.doubao && typeof src.doubao === 'object' ? src.doubao : {}
  const srcLocal = src.local && typeof src.local === 'object' ? src.local : {}

  // Empty string in secret field keeps previous value unless explicit clear flag passed
  const keepOrUpdate = (val, oldVal, clearFlag) => {
    if (clearFlag) return ''
    if (typeof val === 'string' && val.trim()) return val.trim()
    return oldVal || ''
  }

  const validEngines = ['doubao-flash', 'local-auto', 'local-whisper', 'local-mlx-whisper', 'local-whisper-cpp', 'local-command']
  return {
    engine: validEngines.includes(src.engine) ? src.engine : prev.engine || DEFAULT_MEETING_CONFIG.engine,
    dualTrackMode:
      src.dualTrackMode === 'separate-tracks' || src.dualTrackMode === 'energy-1x'
        ? src.dualTrackMode
        : prev.dualTrackMode || 'energy-1x',
    trimSilence: typeof src.trimSilence === 'boolean' ? src.trimSilence : prev.trimSilence ?? true,
    defaultTarget: MEETING_TARGETS.includes(src.defaultTarget)
      ? src.defaultTarget
      : prev.defaultTarget || 'journal',
    defaultGroup: MEETING_GROUPS.includes(src.defaultGroup) ? src.defaultGroup : prev.defaultGroup || '专题笔记',
    preferExternalAudioArchive:
      typeof src.preferExternalAudioArchive === 'boolean'
        ? src.preferExternalAudioArchive
        : prev.preferExternalAudioArchive ?? true,
    autoMigrateOnMount:
      typeof src.autoMigrateOnMount === 'boolean' ? src.autoMigrateOnMount : prev.autoMigrateOnMount ?? true,
    keepRawTracks: typeof src.keepRawTracks === 'boolean' ? src.keepRawTracks : prev.keepRawTracks ?? false,
    doubao: {
      appKey: keepOrUpdate(srcDoubao.appKey, prevDoubao.appKey, srcDoubao.clearAppKey),
      accessKey: keepOrUpdate(srcDoubao.accessKey, prevDoubao.accessKey, srcDoubao.clearAccessKey),
      apiKey: keepOrUpdate(srcDoubao.apiKey, prevDoubao.apiKey, srcDoubao.clearApiKey),
      resourceId:
        typeof srcDoubao.resourceId === 'string' && srcDoubao.resourceId.trim()
          ? srcDoubao.resourceId.trim()
          : prevDoubao.resourceId || DOUBAO_DEFAULT_RESOURCE_ID,
      endpoint:
        typeof srcDoubao.endpoint === 'string' && srcDoubao.endpoint.trim()
          ? srcDoubao.endpoint.trim()
          : prevDoubao.endpoint || DOUBAO_FLASH_ENDPOINT,
    },
    local: {
      model:
        typeof srcLocal.model === 'string' && srcLocal.model.trim()
          ? srcLocal.model.trim()
          : prevLocal.model || 'small',
      language:
        typeof srcLocal.language === 'string' ? srcLocal.language.trim() : prevLocal.language ?? 'zh',
      customCommand:
        typeof srcLocal.customCommand === 'string'
          ? srcLocal.customCommand.trim()
          : prevLocal.customCommand || '',
    },
  }
}

export function formatTranscriptMarkdown(meeting, transcript) {
  const date = meeting.date || todayStr()
  const title = `${meeting.title || '会议录音'} — 逐字稿`
  const speakers = { ...(transcript?.speakers || {}), ...(meeting.speakers || {}) }
  const participants = Array.isArray(meeting.participants) && meeting.participants.length
    ? meeting.participants
    : [...new Set(Object.values(speakers).filter(Boolean))]
  const yamlScalar = (v) => JSON.stringify(String(v ?? ''))
  const yamlList = (arr) =>
    arr.length ? '[' + arr.map((x) => JSON.stringify(String(x))).join(', ') + ']' : '[]'

  const lines = [
    '---',
    'type: reference',
    `title: ${yamlScalar(title)}`,
    'short_title: null',
    'title_aliases: []',
    `date: ${yamlScalar(date)}`,
    `updated_at: ${yamlScalar(todayStr())}`,
    `topics: ${yamlList(meeting.topics || [])}`,
    'tags: ["会议逐字稿"]',
    'research_problems: []',
    `participants: ${yamlList(participants)}`,
    'related_papers: []',
    `retrieval_summary: ${yamlScalar(`会议「${meeting.title || '未命名会议'}」的语音识别逐字稿（时长 ${formatTimestampMs(meeting.durationMs || transcript?.durationMs || 0)}，共 ${transcript?.utterances?.length || 0} 段发言）。`)}`,
    'retrieval_keywords: []',
    'retrieval_questions: []',
    '---',
    '',
    `# ${title}`,
    '',
    `- **会议日期**：${date}`,
    `- **录音时长**：${formatTimestampMs(meeting.durationMs || transcript?.durationMs || 0)}`,
    `- **转写引擎**：${transcript?.engine || '未知'}${transcript?.model ? ` (${transcript.model})` : ''}`,
    participants.length ? `- **参会人 / 说话人**：${participants.join('、')}` : '',
    '',
  ].filter((x) => x !== null)

  if (Array.isArray(meeting.markers) && meeting.markers.length) {
    lines.push('## 会中时间标记', '')
    for (const m of meeting.markers) {
      lines.push(`- \`[${formatTimestampMs(m.timeMs)}]\` ${m.text}`)
    }
    lines.push('')
  }

  lines.push('## 完整逐字稿', '')
  const utterances = Array.isArray(transcript?.utterances) ? transcript.utterances : []
  if (!utterances.length) {
    lines.push('（暂无转写内容）')
  } else {
    for (const u of utterances) {
      const spk = speakers[u.speakerId] || u.speakerId || '发言人'
      const range = `${formatTimestampMs(u.startMs)}–${formatTimestampMs(u.endMs)}`
      lines.push(`- \`[${range}]\` **${spk}**：${u.text}`)
    }
  }
  lines.push('')
  return lines.join('\n')
}

function buildDefaultMeetingFrontmatter(meeting, { transcriptRelLink = '', audioInfoText = '' } = {}) {
  const date = meeting.date || todayStr()
  const title = meeting.title || `会议纪要 ${date}`
  const participants = Array.isArray(meeting.participants) ? meeting.participants : []
  const topics = Array.isArray(meeting.topics) ? meeting.topics : []
  const sources = []
  if (transcriptRelLink) sources.push(transcriptRelLink)
  if (audioInfoText) sources.push(audioInfoText)
  const yamlScalar = (v) => JSON.stringify(String(v ?? ''))
  const yamlList = (arr) =>
    arr.length ? '[' + arr.map((x) => JSON.stringify(String(x))).join(', ') + ']' : '[]'

  return [
    '---',
    'type: meeting',
    `title: ${yamlScalar(title)}`,
    'short_title: null',
    'title_aliases: []',
    `date: ${yamlScalar(date)}`,
    `updated_at: ${yamlScalar(todayStr())}`,
    `topics: ${yamlList(topics)}`,
    'tags: ["会议纪要"]',
    'research_problems: []',
    `participants: ${yamlList(participants)}`,
    'entities: []',
    'related_papers: []',
    `related_notes: ${yamlList(meeting.relatedNotes || [])}`,
    `sources: ${yamlList(sources)}`,
    `retrieval_summary: ${yamlScalar(`会议「${title}」的结构化纪要。`)}`,
    'retrieval_keywords: []',
    'retrieval_questions: []',
    '---',
  ].join('\n')
}

export class NativeRecorderBridge {
  constructor(libraryRoot, options = {}) {
    this.bridgeFile = resolve(
      options.bridgeFile || join(libraryRoot, 'data/runtime/meetings/recorder-bridge.json'),
    )
    this.fetchImpl = options.fetchImpl || globalThis.fetch
  }

  async readInfo() {
    const info = await readJsonOrNull(this.bridgeFile)
    if (!info || !info.port || !info.token) return null
    if (info.pid) {
      try {
        process.kill(Number(info.pid), 0)
      } catch (err) {
        if (err?.code === 'ESRCH') return null
      }
    }
    return info
  }

  async request(path, method = 'GET', body = null, timeoutMs = 4500) {
    const info = await this.readInfo()
    if (!info) return { reachable: false, error: 'macOS 原生录音助手未运行（请通过 launch.py 启动工作台或手动打开 Siling）' }
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const res = await this.fetchImpl(`http://127.0.0.1:${info.port}${path}`, {
        method,
        headers: {
          'X-Recorder-Token': info.token,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: ctrl.signal,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        return { reachable: true, ok: false, error: data.error || `HTTP ${res.status}`, ...data }
      }
      return { reachable: true, ok: true, ...data }
    } catch (err) {
      return { reachable: false, error: err?.name === 'AbortError' ? '连接原生录音助手超时' : err.message }
    } finally {
      clearTimeout(timer)
    }
  }

  async getStatus() {
    return this.request('/status', 'GET', null, 2000)
  }

  async start({ meetingId, mode = 'dual', outputDir }) {
    return this.request('/start', 'POST', { meetingId, mode, outputDir }, 6000)
  }

  async pause() {
    return this.request('/pause', 'POST', {}, 4000)
  }

  async resume() {
    return this.request('/resume', 'POST', {}, 4000)
  }

  async stop() {
    return this.request('/stop', 'POST', {}, 15000)
  }
}

export class MeetingStore {
  constructor(libraryRoot, options = {}) {
    this.libraryRoot = resolve(libraryRoot)
    this.storageDir = resolve(options.storageDir || join(this.libraryRoot, 'data/runtime/meetings'))
    this.configFile = join(this.storageDir, 'asr-config.json')
    this.storage = options.audioStorage || new MeetingAudioStorage(this.libraryRoot, {
      meetingsDir: this.storageDir,
      offloadConfigPath: options.offloadConfigPath,
      externalConfig: options.externalConfig,
      probeVolume: options.probeVolume,
    })
    this.config = { ...DEFAULT_MEETING_CONFIG }
    this.meetings = new Map()
    this.activeId = ''
    this.revision = 0
    this.loaded = false
    this.transcribeJobs = new Map() // meetingId -> { status, stage, message, startedAt, error }
    this.lastMigration = null
  }

  meetingDir(id) {
    return join(this.storageDir, id)
  }

  metaFile(id) {
    return join(this.meetingDir(id), 'meta.json')
  }

  transcriptFile(id) {
    return join(this.meetingDir(id), 'transcript.json')
  }

  async ensureLoaded() {
    if (this.loaded) return
    await mkdir(this.storageDir, { recursive: true })
    const savedCfg = await readJsonOrNull(this.configFile)
    if (savedCfg) {
      this.config = sanitizeConfig(savedCfg, DEFAULT_MEETING_CONFIG)
    }
    const entries = await readdir(this.storageDir, { withFileTypes: true }).catch(() => [])
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.startsWith('meeting-')) continue
      const meta = await readJsonOrNull(this.metaFile(ent.name))
      if (meta && meta.id === ent.name) {
        this.meetings.set(meta.id, meta)
      }
    }
    const sorted = this.sortedMeetings()
    if (sorted.length) this.activeId = sorted[0].id
    this.loaded = true
  }

  sortedMeetings() {
    return [...this.meetings.values()].sort((a, b) =>
      String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')),
    )
  }

  get(id) {
    if (!id) return this.activeId ? this.meetings.get(this.activeId) || null : this.sortedMeetings()[0] || null
    const m = this.meetings.get(id)
    if (!m) throw Error('找不到指定的会议记录')
    return m
  }

  findByChat(chatSessionId) {
    if (!chatSessionId) return null
    for (const m of this.meetings.values()) {
      if (m.chatSessionId === chatSessionId) return m
    }
    return null
  }

  async persistMeeting(meeting) {
    meeting.updatedAt = nowIso()
    this.meetings.set(meeting.id, meeting)
    this.revision += 1
    await atomicWriteJson(this.metaFile(meeting.id), meeting, 0o600)
    return meeting
  }

  async updateConfig(patch) {
    await this.ensureLoaded()
    this.config = sanitizeConfig(patch, this.config)
    this.revision += 1
    await atomicWriteJson(this.configFile, this.config, 0o600)
    return this.publicConfig()
  }

  async publicConfig() {
    const [doubaoCreds, localEngines, externalStatus] = await Promise.all([
      resolveDoubaoCredentials(this.libraryRoot, this.config),
      detectLocalAsrEngines(),
      this.storage.getExternalStatus(),
    ])
    return {
      engine: this.config.engine,
      dualTrackMode: this.config.dualTrackMode,
      trimSilence: this.config.trimSilence,
      defaultTarget: this.config.defaultTarget,
      defaultGroup: this.config.defaultGroup,
      preferExternalAudioArchive: this.config.preferExternalAudioArchive,
      autoMigrateOnMount: this.config.autoMigrateOnMount,
      keepRawTracks: this.config.keepRawTracks,
      doubao: {
        configured: doubaoCreds.configured,
        authMode: doubaoCreds.appKey && doubaoCreds.accessKey ? 'app_access_key' : doubaoCreds.apiKey ? 'api_key' : 'none',
        appKeyHint: maskSecret(doubaoCreds.appKey),
        accessKeyHint: maskSecret(doubaoCreds.accessKey),
        apiKeyHint: maskSecret(doubaoCreds.apiKey),
        resourceId: doubaoCreds.resourceId,
        endpoint: doubaoCreds.endpoint,
        hasUiOverride: Boolean(this.config.doubao?.appKey || this.config.doubao?.apiKey),
      },
      local: {
        ...this.config.local,
        engines: localEngines,
      },
      externalDrive: externalStatus,
    }
  }

  async createMeeting(opts = {}) {
    await this.ensureLoaded()
    const ts = nowIso()
    const date = opts.date || todayStr()
    const timeLabel = clockFmt.format(new Date())
    const id = 'meeting-' + randomUUID()
    const meeting = {
      id,
      title: String(opts.title || '').trim() || `会议记录 ${date} ${timeLabel}`,
      date,
      createdAt: ts,
      updatedAt: ts,
      startedAt: opts.startedAt || ts,
      endedAt: '',
      status: opts.status || 'idle',
      recordMode: ['dual', 'mic', 'system', 'import'].includes(opts.recordMode) ? opts.recordMode : 'dual',
      durationMs: Number(opts.durationMs || 0),
      participants: Array.isArray(opts.participants) ? opts.participants : [],
      hotwords: Array.isArray(opts.hotwords) ? opts.hotwords : [],
      topics: Array.isArray(opts.topics) ? opts.topics : [],
      relatedNotes: Array.isArray(opts.relatedNotes) ? opts.relatedNotes : [],
      notes: String(opts.notes || ''),
      target: MEETING_TARGETS.includes(opts.target) ? opts.target : this.config.defaultTarget,
      group: MEETING_GROUPS.includes(opts.group) ? opts.group : this.config.defaultGroup,
      chatSessionId: 'siling-meeting-' + randomUUID(),
      markers: [],
      audioFiles: {},
      transcriptMeta: null,
      speakers: {},
      proposal: null,
      savedReceipt: null,
      lastError: '',
    }
    this.activeId = id
    await mkdir(join(this.meetingDir(id), 'audio'), { recursive: true })
    await this.persistMeeting(meeting)
    return meeting
  }

  async deleteMeeting(id) {
    await this.ensureLoaded()
    const meeting = this.get(id)
    if (meeting.status === 'recording') throw Error('请先停止当前录音后再删除')
    this.meetings.delete(id)
    if (this.activeId === id) {
      this.activeId = this.sortedMeetings()[0]?.id || ''
    }
    // Remove local meeting metadata/runtime dir (does not delete already-archived external files to prevent accidental loss)
    await rm(this.meetingDir(id), { recursive: true, force: true }).catch(() => {})
    this.revision += 1
    return { deleted: id, activeId: this.activeId }
  }

  async readTranscript(id) {
    return readJsonOrNull(this.transcriptFile(id))
  }

  async saveTranscript(id, transcript) {
    const meeting = this.get(id)
    await atomicWriteJson(this.transcriptFile(id), transcript, 0o600)
    // Preserve any user-renamed speakers while adding newly discovered speakers
    const nextSpeakers = { ...(transcript.speakers || {}) }
    for (const [spkId, label] of Object.entries(meeting.speakers || {})) {
      if (label && label.trim()) nextSpeakers[spkId] = label.trim()
    }
    meeting.speakers = nextSpeakers
    meeting.transcriptMeta = {
      engine: transcript.engine,
      model: transcript.model || '',
      language: transcript.language || 'zh',
      utteranceCount: transcript.utterances?.length || 0,
      durationMs: transcript.durationMs || meeting.durationMs || 0,
      billableDurationMs: transcript.billableDurationMs ?? 0,
      trimmedSavedMs: transcript.trimmedSavedMs ?? 0,
      dualTrackAttribution: transcript.dualTrackAttribution || '',
      cost: transcript.cost || { currency: 'CNY', estimatedCostCny: 0 },
      transcribedAt: transcript.transcribedAt || nowIso(),
    }
    meeting.status = 'ready'
    meeting.lastError = ''
    await this.persistMeeting(meeting)
    return meeting
  }

  pendingOffloadCount() {
    let meetings = 0
    let bytes = 0
    for (const m of this.meetings.values()) {
      const pendingEntries = Object.values(m.audioFiles || {}).filter(
        (e) => e?.localPath && e.location === 'local_pending_offload',
      )
      if (pendingEntries.length) {
        meetings += 1
        for (const e of pendingEntries) bytes += Number(e.bytes || 0)
      }
    }
    return { meetings, bytes }
  }

  async maybeAutoMigrate() {
    if (!this.config.autoMigrateOnMount) return null
    const pending = this.pendingOffloadCount()
    if (!pending.meetings) return null
    const ext = await this.storage.getExternalStatus()
    if (!ext.available) return null
    const result = await this.storage.migrateAllPending(
      this.sortedMeetings(),
      async (meetingId, updatedFiles) => {
        const m = this.meetings.get(meetingId)
        if (!m) return
        m.audioFiles = updatedFiles
        await this.persistMeeting(m)
      },
      { includeLocal: false },
    )
    if (result.migratedFiles > 0 || result.errors?.length) {
      this.lastMigration = { ...result, ranAt: nowIso() }
    }
    return result
  }

  async summaryList() {
    return this.sortedMeetings().map((m) => {
      const rec = m.audioFiles?.recording
      return {
        id: m.id,
        title: m.title,
        date: m.date,
        status: m.status,
        recordMode: m.recordMode,
        durationMs: m.durationMs,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        markerCount: m.markers?.length || 0,
        utteranceCount: m.transcriptMeta?.utteranceCount || 0,
        audioLocation: rec?.location || (rec ? 'local' : 'none'),
        audioBytes: rec?.bytes || 0,
        hasProposal: Boolean(m.proposal),
        savedTitle: m.savedReceipt?.title || '',
        savedTarget: m.savedReceipt?.target || '',
      }
    })
  }
}

export function registerMeeting(ctx, papers, belongs, scope, options = {}) {
  const prompts = options.prompts || null
  const journals = options.journals || {}
  const notesStorage = options.notesStorage || {}
  const store = new MeetingStore(papers.root, options)
  const bridge = options.recorderBridge || new NativeRecorderBridge(papers.root, options)
  const transcribeFn = options.transcribeFn || transcribeMeetingAudio
  let focusSeq = 0

  const json = (data, status = 200) =>
    Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })

  function authorize(session) {
    if (session === 'native-clipper') return 'native-clipper'
    return scope(session)
  }

  async function finalizeRecordedTracks(meeting, { micPath = '', systemPath = '', sourcePath = '', durationMs = 0 } = {}) {
    const tmpOut = join(store.meetingDir(meeting.id), 'audio', 'recording.m4a')
    let compressed
    try {
      compressed = await compressTracksToM4a({
        micPath,
        systemPath,
        sourcePath,
        outputM4aPath: tmpOut,
      })
    } catch (err) {
      // If ffmpeg fails or no audio captured, preserve raw tracks and surface clear error
      meeting.status = 'error'
      meeting.lastError = err.message
      await store.persistMeeting(meeting)
      throw err
    }

    const preferExt = store.config.preferExternalAudioArchive !== false
    const recEntry = await store.storage.placeAudioFile(meeting.id, compressed.path, 'recording.m4a', {
      preferExternal: preferExt,
      removeSource: true,
    })

    const audioFiles = { recording: recEntry }
    // Keep raw mic/system tracks temporarily (or archived) so dual-track energy attribution works during transcription!
    if (micPath && (await stat(micPath).then((s) => s.size > 44).catch(() => false))) {
      audioFiles.mic = await store.storage.placeAudioFile(meeting.id, micPath, 'mic.wav', {
        preferExternal: preferExt,
        removeSource: true,
      })
    }
    if (systemPath && (await stat(systemPath).then((s) => s.size > 44).catch(() => false))) {
      audioFiles.system = await store.storage.placeAudioFile(meeting.id, systemPath, 'system.wav', {
        preferExternal: preferExt,
        removeSource: true,
      })
    }

    meeting.audioFiles = audioFiles
    meeting.durationMs = compressed.durationMs || durationMs || 0
    meeting.endedAt = nowIso()
    meeting.status = 'recorded'
    meeting.lastError = ''
    await store.persistMeeting(meeting)
    return meeting
  }

  async function buildMeetingDetail(meeting) {
    if (!meeting) return null
    const [transcript, audioResolve] = await Promise.all([
      store.readTranscript(meeting.id),
      meeting.audioFiles?.recording
        ? store.storage.resolveAudioEntry(meeting.audioFiles.recording)
        : Promise.resolve({ available: false, offline: false, reason: '' }),
    ])
    return {
      ...meeting,
      audioStatus: {
        available: Boolean(audioResolve.available),
        offline: Boolean(audioResolve.offline),
        location: meeting.audioFiles?.recording?.location || 'none',
        externalPath: meeting.audioFiles?.recording?.externalPath || '',
        volumeName: meeting.audioFiles?.recording?.volumeName || '',
        bytes: meeting.audioFiles?.recording?.bytes || 0,
        reason: audioResolve.reason || '',
      },
      estimatedDoubaoCost: estimateAsrCost({
        engine: 'doubao-flash',
        durationMs: meeting.durationMs || transcript?.durationMs || 0,
      }),
      transcribeJob: store.transcribeJobs.get(meeting.id) || null,
      transcript: transcript
        ? {
            ...transcript,
            speakers: { ...(transcript.speakers || {}), ...(meeting.speakers || {}) },
          }
        : null,
    }
  }

  async function runTranscription(meeting, opts = {}) {
    const existingJob = store.transcribeJobs.get(meeting.id)
    if (existingJob?.status === 'running') {
      throw Error('该会议正在转写中，请稍候完成')
    }
    const audioRes = await store.storage.resolveAudioEntry(meeting.audioFiles?.recording, { forceProbe: true })
    if (!audioRes.available) {
      throw Error(audioRes.reason || '找不到可转写的录音文件')
    }
    const micRes = meeting.audioFiles?.mic
      ? await store.storage.resolveAudioEntry(meeting.audioFiles.mic)
      : { available: false }
    const sysRes = meeting.audioFiles?.system
      ? await store.storage.resolveAudioEntry(meeting.audioFiles.system)
      : { available: false }

    const engine = opts.engine || store.config.engine || 'doubao-flash'
    const dualTrackMode = opts.dualTrackMode || store.config.dualTrackMode || 'energy-1x'
    const trimSilence = typeof opts.trimSilence === 'boolean' ? opts.trimSilence : store.config.trimSilence !== false
    const localModel = opts.localModel || store.config.local?.model || 'small'
    const language = opts.language ?? store.config.local?.language ?? 'zh'
    const hotwords = [
      ...(Array.isArray(meeting.participants) ? meeting.participants : []),
      ...(Array.isArray(meeting.hotwords) ? meeting.hotwords : []),
      ...(Array.isArray(opts.hotwords) ? opts.hotwords : []),
    ]

    const job = {
      status: 'running',
      engine,
      stage: 'prepare',
      message: '准备转写音频…',
      startedAt: nowIso(),
      error: '',
    }
    store.transcribeJobs.set(meeting.id, job)
    meeting.status = 'transcribing'
    meeting.lastError = ''
    await store.persistMeeting(meeting)

    const executeJob = async () => {
      try {
        const result = await transcribeFn({
          libraryRoot: papers.root,
          audioPath: audioRes.path,
          micPath: micRes.available ? micRes.path : '',
          systemPath: sysRes.available ? sysRes.path : '',
          engine,
          dualTrackMode,
          trimSilence,
          localModel,
          language,
          hotwords,
          savedConfig: store.config,
          fetchImpl: options.fetchImpl || globalThis.fetch,
          onProgress: (p) => {
            job.stage = p.stage || job.stage
            job.message = p.message || job.message
            store.revision += 1
          },
        })
        await store.saveTranscript(meeting.id, result)
        job.status = 'done'
        job.stage = 'done'
        job.message = `转写完成（共 ${result.utterances.length} 段）`
        job.finishedAt = nowIso()
        // If user opted not to retain raw WAV tracks after transcription, clean up raw tracks while keeping recording.m4a
        if (!store.config.keepRawTracks) {
          for (const key of ['mic', 'system']) {
            const ent = meeting.audioFiles?.[key]
            if (ent?.localPath) await unlink(ent.localPath).catch(() => {})
            if (ent?.externalPath) await unlink(ent.externalPath).catch(() => {})
            if (meeting.audioFiles?.[key]) delete meeting.audioFiles[key]
          }
          await store.persistMeeting(meeting)
        }
        return result
      } catch (err) {
        job.status = 'error'
        job.error = err.message
        job.message = err.message
        meeting.status = meeting.audioFiles?.recording ? 'recorded' : 'error'
        meeting.lastError = err.message
        await store.persistMeeting(meeting)
        throw err
      }
    }

    if (opts.sync) {
      return executeJob()
    }
    void executeJob().catch(() => {})
    return job
  }

  async function writeTranscriptAttachment(meeting, transcript, target, title) {
    if (target !== 'journal' && target !== 'notes') return { transcriptRelLink: '', transcriptPath: '' }
    const space = target === 'journal' ? journals.journal : journals.notes
    if (!space?.journal?.base) return { transcriptRelLink: '', transcriptPath: '' }
    const baseTitle = String(title || meeting.title || '会议记录').trim()
    const datePrefix = meeting.date || todayStr()
    const rawFolder = /^\d{4}-\d{2}-\d{2}\b/.test(baseTitle) ? baseTitle : `${datePrefix} ${baseTitle}`
    const folderName = sanitizeSegmentName(rawFolder)
    const attachDir = join(space.journal.base, 'attachments', folderName)
    await mkdir(attachDir, { recursive: true })
    const transcriptFile = join(attachDir, '逐字稿.md')
    const md = formatTranscriptMarkdown(meeting, transcript)
    await writeFile(transcriptFile, md, 'utf8')
    const encodedFolder = encodeURIComponent(folderName)
    return {
      transcriptRelLink: `../attachments/${encodedFolder}/${encodeURIComponent('逐字稿.md')}`,
      transcriptPath: transcriptFile,
    }
  }

  function injectSourceLinksIntoMinutes(body, { transcriptRelLink = '', meeting }) {
    const trimmed = String(body || '').trim()
    if (!transcriptRelLink && !meeting?.audioFiles?.recording) return trimmed
    const fmMatch = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(trimmed)
    const bodyOnly = fmMatch ? trimmed.slice(fmMatch[0].length).trimStart() : trimmed
    if (transcriptRelLink && bodyOnly.includes(transcriptRelLink)) return trimmed
    const rec = meeting?.audioFiles?.recording
    const audioNote = rec
      ? rec.location === 'external'
        ? `音频归档：外置盘 ${rec.volumeName || 'PSSD'} (\`${rec.externalPath}\`)`
        : `音频暂存：本机（插盘后将自动迁移至外置盘）`
      : ''
    const refParts = []
    if (transcriptRelLink) refParts.push(`[逐字稿](${transcriptRelLink})`)
    if (audioNote) refParts.push(audioNote)
    if (!refParts.length) return trimmed
    const quoteLine = `> 原始材料：${refParts.join(' · ')}（会议 ID：\`${meeting.id}\`）`

    if (fmMatch) {
      const fm = fmMatch[0].trimEnd()
      return `${fm}\n\n${quoteLine}\n\n${bodyOnly}`
    }
    return `${quoteLine}\n\n${bodyOnly}`
  }

  // Main JSON API
  ctx.connection.fetch.register({
    path: '/api/siling.meeting',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const q = await request.json()
        authorize(q.session)
        await store.ensureLoaded()

        if (q.op === 'view') {
          // Non-blocking auto-migrate check when external drive is newly mounted
          void store.maybeAutoMigrate().catch(() => {})
          const [config, recorder, meetings] = await Promise.all([
            store.publicConfig(),
            bridge.getStatus(),
            store.summaryList(),
          ])
          const current = q.meetingId ? store.get(q.meetingId) : store.get('')
          if (current) store.activeId = current.id
          const detail = current ? await buildMeetingDetail(current) : null
          return json({
            revision: store.revision,
            focusSeq,
            root: papers.root,
            config,
            recorder,
            pendingOffload: store.pendingOffloadCount(),
            lastMigration: store.lastMigration,
            meetings,
            meeting: detail,
          })
        }

        if (q.op === 'focus') {
          focusSeq += 1
          return json({ ok: true, focusSeq, revision: store.revision })
        }

        if (q.op === 'recordStatus') {
          const [recorder, externalDrive] = await Promise.all([
            bridge.getStatus(),
            store.storage.getExternalStatus(),
          ])
          const current = q.meetingId ? store.meetings.get(q.meetingId) : store.get('')
          return json({
            recorder,
            externalDrive,
            pendingOffload: store.pendingOffloadCount(),
            meetingStatus: current?.status || '',
            transcribeJob: current ? store.transcribeJobs.get(current.id) || null : null,
            revision: store.revision,
            focusSeq,
          })
        }

        if (q.op === 'create') {
          const meeting = await store.createMeeting(q)
          return json({ meeting: await buildMeetingDetail(meeting), meetings: await store.summaryList(), revision: store.revision })
        }

        if (q.op === 'select') {
          const meeting = store.get(q.meetingId)
          store.activeId = meeting.id
          return json({ meeting: await buildMeetingDetail(meeting), revision: store.revision })
        }

        if (q.op === 'delete') {
          const res = await store.deleteMeeting(q.meetingId)
          const current = store.get('')
          return json({
            ...res,
            meetings: await store.summaryList(),
            meeting: current ? await buildMeetingDetail(current) : null,
            revision: store.revision,
          })
        }

        if (q.op === 'updateMeta') {
          const meeting = store.get(q.meetingId)
          if (typeof q.title === 'string' && q.title.trim()) meeting.title = q.title.trim().slice(0, 160)
          if (typeof q.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.date)) meeting.date = q.date
          if (Array.isArray(q.participants)) {
            meeting.participants = q.participants.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 30)
          }
          if (Array.isArray(q.hotwords)) {
            meeting.hotwords = q.hotwords.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 100)
          }
          if (Array.isArray(q.topics)) {
            meeting.topics = q.topics.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 16)
          }
          if (Array.isArray(q.relatedNotes)) {
            meeting.relatedNotes = q.relatedNotes.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 20)
          }
          if (typeof q.notes === 'string') meeting.notes = q.notes.slice(0, 20000)
          if (MEETING_TARGETS.includes(q.target)) meeting.target = q.target
          if (MEETING_GROUPS.includes(q.group)) meeting.group = q.group
          await store.persistMeeting(meeting)
          return json({ meeting: await buildMeetingDetail(meeting), meetings: await store.summaryList(), revision: store.revision })
        }

        if (q.op === 'config') {
          const config = await store.updateConfig(q.config || q)
          return json({ config, revision: store.revision })
        }

        // Start native macOS recording from Web UI
        if (q.op === 'startRecord') {
          const mode = ['dual', 'mic', 'system'].includes(q.mode) ? q.mode : 'dual'
          let meeting = q.meetingId ? store.get(q.meetingId) : null
          if (!meeting || meeting.audioFiles?.recording) {
            meeting = await store.createMeeting({
              title: q.title,
              recordMode: mode,
              participants: q.participants,
              hotwords: q.hotwords,
              topics: q.topics,
              target: q.target,
              group: q.group,
              status: 'recording',
            })
          } else {
            meeting.recordMode = mode
            meeting.status = 'recording'
            meeting.startedAt = nowIso()
            meeting.lastError = ''
            await store.persistMeeting(meeting)
          }
          const rawDir = join(store.meetingDir(meeting.id), 'raw')
          await mkdir(rawDir, { recursive: true })
          const started = await bridge.start({ meetingId: meeting.id, mode, outputDir: rawDir })
          if (!started.reachable || !started.ok) {
            meeting.status = 'idle'
            meeting.lastError = started.error || '无法启动原生双轨录音'
            await store.persistMeeting(meeting)
            throw Error(started.error || '无法启动 macOS 原生录音助手')
          }
          return json({
            meeting: await buildMeetingDetail(meeting),
            meetings: await store.summaryList(),
            recorder: started,
            revision: store.revision,
          })
        }

        if (q.op === 'pauseRecord') {
          const res = await bridge.pause()
          if (!res.reachable || !res.ok) throw Error(res.error || '暂停录音失败')
          if (q.meetingId && store.meetings.has(q.meetingId)) {
            const m = store.get(q.meetingId)
            m.status = 'paused'
            await store.persistMeeting(m)
          }
          return json({ recorder: res, revision: store.revision })
        }

        if (q.op === 'resumeRecord') {
          const res = await bridge.resume()
          if (!res.reachable || !res.ok) throw Error(res.error || '继续录音失败')
          if (q.meetingId && store.meetings.has(q.meetingId)) {
            const m = store.get(q.meetingId)
            m.status = 'recording'
            await store.persistMeeting(m)
          }
          return json({ recorder: res, revision: store.revision })
        }

        if (q.op === 'stopRecord') {
          const stopped = await bridge.stop()
          if (!stopped.reachable || !stopped.ok) throw Error(stopped.error || '停止录音失败')
          const targetId = q.meetingId || stopped.meetingId || store.activeId
          const meeting = store.get(targetId)
          await finalizeRecordedTracks(meeting, {
            micPath: stopped.micPath || '',
            systemPath: stopped.systemPath || '',
            durationMs: Number(stopped.durationMs || 0),
          })
          return json({
            meeting: await buildMeetingDetail(meeting),
            meetings: await store.summaryList(),
            recorder: stopped,
            pendingOffload: store.pendingOffloadCount(),
            revision: store.revision,
          })
        }

        // Native macOS floating dock / menu bar lifecycle callbacks
        if (q.op === 'nativeStart') {
          const mode = ['dual', 'mic', 'system'].includes(q.mode) ? q.mode : 'dual'
          const meeting = await store.createMeeting({
            title: q.title,
            recordMode: mode,
            status: 'recording',
          })
          const rawDir = join(store.meetingDir(meeting.id), 'raw')
          await mkdir(rawDir, { recursive: true })
          return json({
            meetingId: meeting.id,
            title: meeting.title,
            outputDir: rawDir,
            revision: store.revision,
          })
        }

        if (q.op === 'nativeStop') {
          const meeting = store.get(q.meetingId)
          await finalizeRecordedTracks(meeting, {
            micPath: q.micPath || '',
            systemPath: q.systemPath || '',
            durationMs: Number(q.durationMs || 0),
          })
          return json({
            ok: true,
            meetingId: meeting.id,
            durationMs: meeting.durationMs,
            audioLocation: meeting.audioFiles?.recording?.location || 'local',
            revision: store.revision,
          })
        }

        if (q.op === 'addMarker' || q.op === 'nativeMarker') {
          const meeting = store.get(q.meetingId)
          const text = String(q.text || '').trim().slice(0, 500)
          if (!text) throw Error('时间标记内容不能为空')
          let timeMs = Number(q.timeMs)
          if (!Number.isFinite(timeMs) || timeMs < 0) {
            const st = await bridge.getStatus()
            timeMs = st.reachable && st.meetingId === meeting.id ? Number(st.elapsedMs || 0) : 0
          }
          const marker = {
            id: 'marker-' + randomUUID().slice(0, 8),
            timeMs: Math.max(0, Math.round(timeMs)),
            text,
            createdAt: nowIso(),
          }
          meeting.markers = [...(meeting.markers || []), marker].sort((a, b) => a.timeMs - b.timeMs)
          await store.persistMeeting(meeting)
          return json({ marker, meeting: await buildMeetingDetail(meeting), revision: store.revision })
        }

        if (q.op === 'deleteMarker') {
          const meeting = store.get(q.meetingId)
          meeting.markers = (meeting.markers || []).filter((m) => m.id !== q.markerId)
          await store.persistMeeting(meeting)
          return json({ meeting: await buildMeetingDetail(meeting), revision: store.revision })
        }

        if (q.op === 'transcribe') {
          const meeting = store.get(q.meetingId)
          const job = await runTranscription(meeting, {
            engine: q.engine,
            dualTrackMode: q.dualTrackMode,
            trimSilence: q.trimSilence,
            localModel: q.localModel,
            language: q.language,
            hotwords: q.hotwords,
            sync: Boolean(q.sync),
          })
          return json({
            job,
            meeting: await buildMeetingDetail(meeting),
            meetings: await store.summaryList(),
            revision: store.revision,
          })
        }

        if (q.op === 'renameSpeaker') {
          const meeting = store.get(q.meetingId)
          const speakerId = String(q.speakerId || '').trim()
          const label = String(q.label || '').trim().slice(0, 60)
          if (!speakerId || !label) throw Error('发言人标识与名称不能为空')
          meeting.speakers = { ...(meeting.speakers || {}), [speakerId]: label }
          if (!meeting.participants.includes(label) && label !== '我') {
            meeting.participants = [...meeting.participants, label]
          }
          await store.persistMeeting(meeting)
          return json({ meeting: await buildMeetingDetail(meeting), revision: store.revision })
        }

        if (q.op === 'migrateAudio') {
          const result = await store.storage.migrateAllPending(
            store.sortedMeetings(),
            async (meetingId, updatedFiles) => {
              const m = store.meetings.get(meetingId)
              if (!m) return
              m.audioFiles = updatedFiles
              await store.persistMeeting(m)
            },
            { includeLocal: Boolean(q.includeLocal) },
          )
          store.lastMigration = { ...result, ranAt: nowIso() }
          const current = q.meetingId ? store.get(q.meetingId) : store.get('')
          return json({
            migration: result,
            externalDrive: await store.storage.getExternalStatus({ force: true }),
            pendingOffload: store.pendingOffloadCount(),
            meetings: await store.summaryList(),
            meeting: current ? await buildMeetingDetail(current) : null,
            revision: store.revision,
          })
        }

        if (q.op === 'searchNotes') {
          const items = await searchDestinationNotes({
            root: papers.root,
            journals,
            notesStorage,
            target: q.target || 'journal',
            query: q.query || '',
            limit: q.limit || 25,
          })
          return json({ items })
        }

        if (q.op === 'saveProposal' || q.op === 'saveMinutes') {
          const meeting = store.get(q.meetingId)
          const proposal = q.op === 'saveProposal' ? meeting.proposal : null
          if (q.op === 'saveProposal' && !proposal) throw Error('没有待审阅的会议纪要草稿')
          if (q.proposalId && proposal && proposal.id !== q.proposalId) throw Error('草稿已更新，请重新核对')

          const target = q.target || proposal?.target || meeting.target || 'journal'
          const mode = q.mode || proposal?.mode || 'create'
          const group = q.group || proposal?.group || meeting.group || '专题笔记'
          const title = String(q.title ?? proposal?.title ?? meeting.title ?? '').trim() || `会议纪要 ${meeting.date || todayStr()}`
          const rawBody = String(q.body ?? proposal?.body ?? '').trim()
          if (!rawBody) throw Error('会议纪要正文不能为空')

          const transcript = await store.readTranscript(meeting.id)
          const { transcriptRelLink, transcriptPath } = transcript
            ? await writeTranscriptAttachment(meeting, transcript, target, title)
            : { transcriptRelLink: '', transcriptPath: '' }

          let finalBody = rawBody
          const hasFm = /^\uFEFF?---[ \t]*\r?\n/.test(finalBody)
          if (mode === 'create' && !hasFm) {
            const rec = meeting.audioFiles?.recording
            const audioInfoText = rec?.externalPath || rec?.localPath || ''
            finalBody = buildDefaultMeetingFrontmatter(meeting, { transcriptRelLink, audioInfoText }) + '\n\n' + finalBody
          }
          finalBody = injectSourceLinksIntoMinutes(finalBody, { transcriptRelLink, meeting })

          const receipt = await commitDestinationNote({
            root: papers.root,
            journals,
            notesStorage,
            chatSessionId: meeting.chatSessionId,
            basket: { items: [] },
            target,
            mode,
            group,
            targetId: q.targetId ?? proposal?.targetId ?? '',
            expectedRevision: q.expectedRevision ?? proposal?.baseRevision ?? null,
            title,
            body: finalBody,
            noteType: q.noteType || proposal?.noteType || 'discussion',
            topics: q.topics || proposal?.topics || meeting.topics || [],
            tags: q.tags || proposal?.tags || ['会议纪要'],
            summary: q.summary || proposal?.summary || '',
            requestId: proposal?.id || 'meeting-' + randomUUID(),
            addFrontmatterIfMissing: false,
          })

          meeting.savedReceipt = {
            ...receipt,
            transcriptRelLink,
            transcriptPath,
          }
          if (proposal) meeting.proposal = null
          await store.persistMeeting(meeting)
          return json({
            receipt: meeting.savedReceipt,
            meeting: await buildMeetingDetail(meeting),
            meetings: await store.summaryList(),
            revision: store.revision,
          })
        }

        if (q.op === 'dismissProposal') {
          const meeting = store.get(q.meetingId)
          if (!q.proposalId || meeting.proposal?.id === q.proposalId) {
            meeting.proposal = null
            await store.persistMeeting(meeting)
          }
          return json({ meeting: await buildMeetingDetail(meeting), revision: store.revision })
        }

        throw Error('未知会议语音操作：' + String(q.op || ''))
      } catch (err) {
        return json({ error: err.message }, 400)
      }
    },
  })

  // Upload external audio/video file or browser microphone recording
  ctx.connection.fetch.register({
    path: '/api/siling.meeting-upload',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const url = new URL(request.url)
        authorize(url.searchParams.get('session'))
        await store.ensureLoaded()
        const rawFilename = basename(url.searchParams.get('filename') || 'recording.webm')
        const ext = extname(rawFilename).toLowerCase() || '.webm'
        if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
          throw Error(`不支持的音频格式（${ext}），支持 m4a / mp3 / wav / mp4 / webm / ogg / flac`)
        }
        const buf = Buffer.from(await request.arrayBuffer())
        if (!buf.length) throw Error('上传的音频文件为空')
        if (buf.length > MAX_UPLOAD_BYTES) throw Error('音频文件超过 512 MiB 上限')

        const meetingId = url.searchParams.get('meetingId') || ''
        const titleParam = url.searchParams.get('title') || basename(rawFilename, ext)
        const modeParam = url.searchParams.get('mode') || 'import'
        let meeting = meetingId && store.meetings.has(meetingId) ? store.get(meetingId) : null
        if (!meeting) {
          meeting = await store.createMeeting({
            title: titleParam,
            recordMode: modeParam === 'mic' ? 'mic' : 'import',
            status: 'recorded',
          })
        }
        const incomingPath = join(store.meetingDir(meeting.id), 'raw', `incoming-${randomUUID().slice(0, 6)}${ext}`)
        await mkdir(dirname(incomingPath), { recursive: true })
        await writeFile(incomingPath, buf)
        try {
          const dur = await probeAudioDurationMs(incomingPath)
          await finalizeRecordedTracks(meeting, { sourcePath: incomingPath, durationMs: dur })
        } finally {
          await unlink(incomingPath).catch(() => {})
        }

        return json({
          meeting: await buildMeetingDetail(meeting),
          meetings: await store.summaryList(),
          pendingOffload: store.pendingOffloadCount(),
          revision: store.revision,
        })
      } catch (err) {
        return json({ error: err.message }, 400)
      }
    },
  })

  // Audio playback asset endpoint with HTTP Range streaming support
  ctx.connection.fetch.register({
    path: '/api/siling.meeting-asset',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const url = new URL(request.url)
        authorize(url.searchParams.get('session'))
        await store.ensureLoaded()
        const meeting = store.get(url.searchParams.get('id'))
        const resolved = await store.storage.resolveAudioEntry(meeting.audioFiles?.recording, { forceProbe: true })
        if (!resolved.available) {
          return json({ error: resolved.reason || '音频不可用', offline: Boolean(resolved.offline) }, resolved.offline ? 503 : 404)
        }
        const fileStat = await stat(resolved.path)
        const total = fileStat.size
        const range = request.headers.get('range')
        const contentType = extname(resolved.path).toLowerCase() === '.wav' ? 'audio/wav' : 'audio/mp4'

        if (range) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
          if (m) {
            const start = m[1] ? Number.parseInt(m[1], 10) : 0
            const end = m[2] ? Math.min(total - 1, Number.parseInt(m[2], 10)) : total - 1
            if (start <= end && start < total) {
              const stream = createReadStream(resolved.path, { start, end })
              return new Response(stream, {
                status: 206,
                headers: {
                  'Content-Type': contentType,
                  'Content-Range': `bytes ${start}-${end}/${total}`,
                  'Accept-Ranges': 'bytes',
                  'Content-Length': String(end - start + 1),
                  'Cache-Control': 'no-store',
                },
              })
            }
          }
        }
        const stream = createReadStream(resolved.path)
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': contentType,
            'Accept-Ranges': 'bytes',
            'Content-Length': String(total),
            'Cache-Control': 'no-store',
          },
        })
      } catch (err) {
        return json({ error: err.message }, 404)
      }
    },
  })

  async function commitMeetingMinutes(meeting, opts = {}) {
    const proposal = opts.proposal || null
    const target = opts.target || proposal?.target || meeting.target || 'journal'
    const mode = opts.mode || proposal?.mode || 'create'
    const group = opts.group || proposal?.group || meeting.group || '专题笔记'
    const title = String(opts.title ?? proposal?.title ?? meeting.title ?? '').trim() || `会议纪要 ${meeting.date || todayStr()}`
    const rawBody = String(opts.body ?? proposal?.body ?? '').trim()
    if (!rawBody) throw Error('会议纪要正文不能为空')

    const transcript = await store.readTranscript(meeting.id)
    const { transcriptRelLink, transcriptPath } = transcript
      ? await writeTranscriptAttachment(meeting, transcript, target, title)
      : { transcriptRelLink: '', transcriptPath: '' }

    let finalBody = rawBody
    const hasFm = /^\uFEFF?---[ \t]*\r?\n/.test(finalBody)
    if (mode === 'create' && !hasFm) {
      const rec = meeting.audioFiles?.recording
      const audioInfoText = rec?.externalPath || rec?.localPath || ''
      finalBody = buildDefaultMeetingFrontmatter(meeting, { transcriptRelLink, audioInfoText }) + '\n\n' + finalBody
    }
    finalBody = injectSourceLinksIntoMinutes(finalBody, { transcriptRelLink, meeting })

    const receipt = await commitDestinationNote({
      root: papers.root,
      journals,
      notesStorage,
      chatSessionId: meeting.chatSessionId,
      basket: { items: [] },
      target,
      mode,
      group,
      targetId: opts.targetId ?? proposal?.targetId ?? '',
      expectedRevision: opts.expectedRevision ?? proposal?.baseRevision ?? null,
      title,
      body: finalBody,
      noteType: opts.noteType || proposal?.noteType || 'discussion',
      topics: opts.topics || proposal?.topics || meeting.topics || [],
      tags: opts.tags || proposal?.tags || ['会议纪要'],
      summary: opts.summary || proposal?.summary || '',
      requestId: proposal?.id || 'meeting-' + randomUUID(),
      addFrontmatterIfMissing: false,
    })

    meeting.savedReceipt = {
      ...receipt,
      transcriptRelLink,
      transcriptPath,
    }
    if (proposal) meeting.proposal = null
    await store.persistMeeting(meeting)
    return meeting.savedReceipt
  }

  const notifyHub = (action, entityId = '', targetModule = '') => {
    const hub = ctx.get?.('agentHub') || ctx.agentHub
    hub?.notifyWorkspaceUpdated?.({ workspace: 'library', module: 'meeting', action, entityId })
    if (targetModule === 'notes' || targetModule === 'journal') {
      hub?.notifyWorkspaceUpdated?.({ workspace: 'library', module: targetModule, action, entityId })
    }
  }

  function buildMeetingContextPayload(meeting, { compact = false } = {}) {
    const prune = (obj) => {
      const out = {}
      for (const [k, v] of Object.entries(obj || {})) {
        if (v === '' || v === null || v === undefined || v === false) continue
        if (Array.isArray(v) && v.length === 0) continue
        if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) continue
        out[k] = v
      }
      return out
    }
    const allMarkers = Array.isArray(meeting.markers) ? meeting.markers : []
    const markerCap = compact ? 20 : allMarkers.length
    return prune({
      meetingId: meeting.id,
      title: meeting.title,
      date: meeting.date,
      status: meeting.status,
      duration: formatTimestampMs(meeting.durationMs),
      participants: meeting.participants,
      speakers: meeting.speakers,
      topics: meeting.topics,
      hotwords: meeting.hotwords,
      notes: meeting.notes,
      relatedNotes: meeting.relatedNotes,
      preferredTarget: meeting.target,
      preferredGroup: meeting.group,
      markers: allMarkers.slice(0, markerCap).map((m) => ({
        time: formatTimestampMs(m.timeMs),
        ...(compact ? {} : { timeMs: m.timeMs }),
        text: m.text,
      })),
      ...(allMarkers.length > markerCap ? { markersTruncated: allMarkers.length - markerCap } : {}),
      transcriptMeta: meeting.transcriptMeta,
      pendingProposal: meeting.proposal
        ? prune({ id: meeting.proposal.id, mode: meeting.proposal.mode, target: meeting.proposal.target, title: meeting.proposal.title })
        : null,
      savedReceipt: meeting.savedReceipt || null,
    })
  }

  async function executeMeetingToolAction(args = {}, { sessionId = '' } = {}) {
    await store.ensureLoaded()
    if (args.action === 'list') {
      const meetings = await store.summaryList()
      return { count: meetings.length, meetings }
    }
    const meeting =
      (args.meetingId && store.meetings.has(args.meetingId) ? store.get(args.meetingId) : null) ||
      (sessionId ? store.findByChat(sessionId) : null) ||
      store.get('')
    if (!meeting) throw Error('当前没有选中的会议记录')

    if (args.action === 'context') {
      return buildMeetingContextPayload(meeting)
    }

    if (args.action === 'read_transcript') {
      const transcript = await store.readTranscript(meeting.id)
      if (!transcript?.utterances?.length) {
        return { total: 0, offset: 0, lines: [], note: '该会议尚未完成转写或无语音内容' }
      }
      const speakers = { ...(transcript.speakers || {}), ...(meeting.speakers || {}) }
      let items = transcript.utterances
      if (args.query && args.query.trim()) {
        const qLower = args.query.trim().toLocaleLowerCase()
        items = items.filter((u) => {
          const spk = (speakers[u.speakerId] || u.speakerId || '').toLocaleLowerCase()
          return u.text.toLocaleLowerCase().includes(qLower) || spk.includes(qLower)
        })
      }
      const offset = args.offset || 0
      const limit = args.limit || 80
      const slice = items.slice(offset, offset + limit)
      return {
        total: items.length,
        offset,
        nextOffset: offset + slice.length < items.length ? offset + slice.length : null,
        lines: slice.map((u) => ({
          time: `${formatTimestampMs(u.startMs)}–${formatTimestampMs(u.endMs)}`,
          speaker: speakers[u.speakerId] || u.speakerId || '发言人',
          text: u.text,
        })),
      }
    }

    if (args.action === 'search_notes') {
      const target = args.target || meeting.target || 'all'
      const items = await searchDestinationNotes({
        root: papers.root,
        journals,
        notesStorage,
        target,
        query: args.query || '',
        limit: 25,
      })
      return { target, count: items.length, items }
    }

    if (args.action === 'read_note') {
      if (!args.id) throw Error('read_note 需要指定目标笔记 id')
      const target = args.target && args.target !== 'all' ? args.target : meeting.target || 'journal'
      const note = await readDestinationNote({
        root: papers.root,
        journals,
        notesStorage,
        target,
        id: args.id,
        offset: args.offset || 0,
      })
      return {
        target: note.target,
        id: note.id,
        title: note.title,
        revision: note.revision,
        total: note.total,
        text: note.body,
      }
    }

    if (args.action === 'update_meta') {
      if (typeof args.title === 'string' && args.title.trim()) meeting.title = args.title.trim().slice(0, 160)
      if (Array.isArray(args.participants)) {
        meeting.participants = args.participants.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 40)
      }
      if (args.speakers && typeof args.speakers === 'object' && !Array.isArray(args.speakers)) {
        const nextSpeakers = { ...(meeting.speakers || {}) }
        for (const [k, v] of Object.entries(args.speakers)) {
          const idKey = String(k || '').trim()
          const labelVal = String(v || '').trim().slice(0, 60)
          if (idKey && labelVal) {
            nextSpeakers[idKey] = labelVal
            if (!meeting.participants.includes(labelVal) && labelVal !== '我') {
              meeting.participants = [...meeting.participants, labelVal]
            }
          }
        }
        meeting.speakers = nextSpeakers
      }
      if (Array.isArray(args.topics)) {
        meeting.topics = args.topics.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 16)
      }
      if (Array.isArray(args.hotwords)) {
        meeting.hotwords = args.hotwords.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 40)
      }
      if (typeof args.notes === 'string') meeting.notes = args.notes.slice(0, 20_000)
      if (args.target && ['journal', 'notes', 'research-notes'].includes(args.target)) meeting.target = args.target
      if (args.group && MEETING_GROUPS.includes(args.group)) meeting.group = args.group
      if (Array.isArray(args.addMarkers) && args.addMarkers.length) {
        const added = args.addMarkers
          .filter((m) => m && String(m.text || '').trim())
          .slice(0, 30)
          .map((m) => ({
            id: 'mk-' + randomUUID().slice(0, 8),
            timeMs: Math.max(0, Number(m.timeMs) || 0),
            text: String(m.text || '').trim().slice(0, 400),
            createdAt: nowIso(),
          }))
        meeting.markers = [...(meeting.markers || []), ...added].sort((a, b) => a.timeMs - b.timeMs)
      }
      await store.persistMeeting(meeting)
      notifyHub('meeting.update_meta', meeting.id)
      return {
        status: '已更新会议元信息',
        meetingId: meeting.id,
        title: meeting.title,
        participants: meeting.participants,
        speakers: meeting.speakers,
        topics: meeting.topics,
        markerCount: (meeting.markers || []).length,
      }
    }

    if (args.action === 'save_minutes') {
      if (args.mode && args.mode !== 'create') {
        throw Error('修改或追加已有笔记必须使用 propose 提交界面 Diff 审阅，save_minutes 仅用于直接创建新会议纪要')
      }
      const receipt = await commitMeetingMinutes(meeting, {
        target: args.target && args.target !== 'all' ? args.target : meeting.target || 'journal',
        mode: 'create',
        group: MEETING_GROUPS.includes(args.group) ? args.group : meeting.group || store.config.defaultGroup,
        title: args.title?.trim() || meeting.title || `${meeting.date || todayStr()} 会议纪要`,
        body: String(args.body || '').trim(),
        noteType: RESEARCH_NOTE_TYPES.includes(args.noteType) ? args.noteType : 'discussion',
        topics: Array.isArray(args.topics) ? args.topics.slice(0, 12) : meeting.topics || [],
        tags: Array.isArray(args.tags) ? args.tags.slice(0, 16) : ['会议纪要'],
        summary: String(args.summary || '').trim().slice(0, 400),
      })
      notifyHub('meeting.save_minutes', receipt.id || meeting.id, receipt.target)
      return {
        status: '会议纪要已归档保存',
        receipt,
      }
    }

    if (args.action === 'propose') {
      const body = String(args.body || '').trim()
      if (!body || body.length > 240_000) throw Error('提案正文为空或超出长度限制')
      const mode = args.mode || 'create'
      const target = args.target && args.target !== 'all' ? args.target : meeting.target || 'journal'
      let baseBody = ''
      let baseRevision = null
      let targetTitle = args.title?.trim() || meeting.title || ''
      if (mode !== 'create') {
        if (!args.targetId) throw Error('append/update 提案必须指定 targetId')
        const existing = await readDestinationNote({
          root: papers.root,
          journals,
          notesStorage,
          target,
          id: args.targetId,
        })
        baseBody = existing.fullBody
        baseRevision = existing.revision
        if (!targetTitle) targetTitle = existing.title
      }
      const proposal = {
        id: 'meeting-proposal-' + randomUUID(),
        mode,
        target,
        group: MEETING_GROUPS.includes(args.group) ? args.group : meeting.group || store.config.defaultGroup,
        targetId: args.targetId || '',
        title: targetTitle || `${meeting.date || todayStr()} 会议纪要`,
        body,
        baseBody,
        baseRevision,
        noteType: RESEARCH_NOTE_TYPES.includes(args.noteType) ? args.noteType : 'discussion',
        topics: Array.isArray(args.topics) ? args.topics.slice(0, 12) : meeting.topics || [],
        tags: Array.isArray(args.tags) ? args.tags.slice(0, 16) : ['会议纪要'],
        summary: String(args.summary || '').trim().slice(0, 400),
        reason: String(args.reason || '').trim().slice(0, 400),
        createdAt: nowIso(),
      }
      meeting.proposal = proposal
      await store.persistMeeting(meeting)
      notifyHub('meeting.propose', meeting.id)
      return {
        status: '待界面审阅',
        proposalId: proposal.id,
        target: proposal.target,
        mode: proposal.mode,
        title: proposal.title,
        targetId: proposal.targetId,
      }
    }

    throw Error('未知操作')
  }

  async function getBridgeContext({ entityId = '', sessionId = '', extra = {} } = {}) {
    await store.ensureLoaded()
    const meeting =
      (entityId && store.meetings.has(entityId) ? store.get(entityId) : null) ||
      (sessionId ? store.findByChat(sessionId) : null) ||
      store.get('')
    const guide = prompts ? prompts.getTextSyncFallback('meeting.minutes') : getDefaultPromptText('meeting.minutes')
    const compact = Boolean(extra?.promptCompact)
    if (!meeting) {
      const list = await store.summaryList()
      return {
        promptGuide: guide,
        summaryText: JSON.stringify({ activeMeeting: null, meetings: list.slice(0, compact ? 6 : 10) }),
        bridgeSessionId: sessionId || '',
      }
    }
    return {
      promptGuide: guide,
      summaryText: JSON.stringify(buildMeetingContextPayload(meeting, { compact })),
      bridgeSessionId: meeting.chatSessionId || sessionId || '',
    }
  }

  // DSH Agent system prompt context injection
  ctx.systemPrompt.context({
    name: 'siling:meeting',
    order: 130,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      const session = agent?.session
      if (!belongs(session) || !MEETING_SESSION_RE.test(session.id)) return ''
      const meeting = store.findByChat(session.id) || (store.loaded ? store.get('') : null)
      if (!meeting) return ''
      const guide = prompts ? prompts.getTextSyncFallback('meeting.minutes') : getDefaultPromptText('meeting.minutes')
      const payload = buildMeetingContextPayload(meeting)
      return guide + '\n' + JSON.stringify(payload)
    },
  })

  // DSH Agent Tool: siling_meeting
  ctx.tools.register({
    name: 'siling_meeting',
    description:
      'Inspect meetings, read timestamped transcripts in pages, update meeting metadata (title, speakers, participants, topics, markers, notes), search/read existing notes, propose structured meeting minutes (type: meeting) for GUI Diff review (propose), or directly archive new meeting minutes with transcript attachment (save_minutes, create-only) when explicitly requested.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'context', 'read_transcript', 'search_notes', 'read_note', 'update_meta', 'propose', 'save_minutes'] },
        meetingId: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        query: { type: 'string' },
        target: { type: 'string', enum: ['journal', 'notes', 'research-notes', 'all'] },
        id: { type: 'string' },
        mode: { type: 'string', enum: ['create', 'append', 'update'] },
        group: { type: 'string', enum: MEETING_GROUPS },
        targetId: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        notes: { type: 'string' },
        participants: { type: 'array', items: { type: 'string' } },
        speakers: { type: 'object', additionalProperties: { type: 'string' } },
        hotwords: { type: 'array', items: { type: 'string' } },
        addMarkers: {
          type: 'array',
          items: {
            type: 'object',
            required: ['text'],
            properties: { timeMs: { type: 'number', minimum: 0 }, text: { type: 'string' } },
          },
        },
        noteType: { type: 'string', enum: RESEARCH_NOTE_TYPES },
        topics: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        summary: { type: 'string' },
        reason: { type: 'string' },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, { agent }) {
      if (!belongs(agent?.session)) throw Error('此工具仅供 Library 工作目录中的会话使用')
      const res = await executeMeetingToolAction(args, { sessionId: agent.session.id })
      return JSON.stringify(res)
    },
  })

  return { store, bridge, executeAction: executeMeetingToolAction, getBridgeContext }
}
