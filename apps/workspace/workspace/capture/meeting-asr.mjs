import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DOUBAO_FLASH_ENDPOINT = 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash'
export const DOUBAO_DEFAULT_RESOURCE_ID = 'volc.bigasr.auc_turbo'
export const DOUBAO_PRICE_PER_HOUR_CNY = 0.8
const MAX_DOUBAO_CHUNK_SEC = 20 * 60 // 20 min per flash request (compressed ~9.6 MB @ 64kbps mp3)
const FFMPEG_CANDIDATES = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg']
const FFPROBE_CANDIDATES = ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', 'ffprobe']

async function resolveExecutable(candidates) {
  for (const bin of candidates) {
    if (bin.includes('/')) {
      const ok = await stat(bin).then((s) => s.isFile()).catch(() => false)
      if (ok) return bin
    } else {
      try {
        const { stdout } = await execFileAsync('/usr/bin/which', [bin], { timeout: 3000 })
        const found = stdout.trim()
        if (found) return found
      } catch {
        // continue
      }
    }
  }
  return ''
}

export async function findFfmpeg() {
  return resolveExecutable(FFMPEG_CANDIDATES)
}

export async function findFfprobe() {
  return resolveExecutable(FFPROBE_CANDIDATES)
}

/**
 * Parse simple KEY=VALUE lines from `<libraryRoot>/.env` without mutating process.env.
 */
export async function readEnvFile(filePath) {
  const out = {}
  let raw = ''
  try {
    raw = await readFile(filePath, 'utf8')
  } catch {
    return out
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let val = trimmed.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    out[key] = val
  }
  return out
}

import { resolveCodeRoot } from '../../siling-paths.mjs'

/**
 * Resolve effective Doubao credentials: UI config override > process.env > .env file.
 */
export async function resolveDoubaoCredentials(libraryRoot, savedConfig = {}) {
  const codeRoot = resolveCodeRoot(import.meta.url)
  const homeEnv = await readEnvFile(join(libraryRoot, '.env'))
  const codeEnv = codeRoot && codeRoot !== libraryRoot ? await readEnvFile(join(codeRoot, '.env')) : {}
  const dotenv = { ...codeEnv, ...homeEnv }
  const doubao = savedConfig?.doubao || {}
  const pick = (uiVal, ...envKeys) => {
    if (typeof uiVal === 'string' && uiVal.trim()) return uiVal.trim()
    for (const k of envKeys) {
      if (process.env[k]?.trim()) return process.env[k].trim()
      if (dotenv[k]?.trim()) return dotenv[k].trim()
    }
    return ''
  }
  const apiKey = pick(doubao.apiKey, 'VOLC_ASR_API_KEY', 'DOUBAO_ASR_API_KEY')
  const appKey = pick(doubao.appKey, 'VOLC_ASR_APP_KEY', 'VOLC_ASR_APP_ID', 'DOUBAO_ASR_APP_ID')
  const accessKey = pick(doubao.accessKey, 'VOLC_ASR_ACCESS_KEY', 'VOLC_ASR_ACCESS_TOKEN', 'DOUBAO_ASR_ACCESS_TOKEN')
  const resourceId =
    pick(doubao.resourceId, 'VOLC_ASR_RESOURCE_ID', 'DOUBAO_ASR_RESOURCE_ID') || DOUBAO_DEFAULT_RESOURCE_ID
  const endpoint = pick(doubao.endpoint, 'VOLC_ASR_ENDPOINT') || DOUBAO_FLASH_ENDPOINT
  const configured = Boolean(apiKey || (appKey && accessKey))
  return { apiKey, appKey, accessKey, resourceId, endpoint, configured }
}

/**
 * Detect installed local offline ASR runtimes on this machine.
 */
export async function detectLocalAsrEngines() {
  const [whisperBin, mlxBin, whisperCliBin] = await Promise.all([
    resolveExecutable(['/opt/homebrew/bin/whisper', '/usr/local/bin/whisper', 'whisper']),
    resolveExecutable(['/opt/homebrew/bin/mlx_whisper', '/usr/local/bin/mlx_whisper', 'mlx_whisper']),
    resolveExecutable(['/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli', 'whisper-cli']),
  ])
  return {
    'local-mlx-whisper': {
      available: Boolean(mlxBin),
      bin: mlxBin,
      label: '本地 MLX-Whisper（Apple Silicon GPU 加速，免费离线）',
    },
    'local-whisper': {
      available: Boolean(whisperBin),
      bin: whisperBin,
      label: '本地 OpenAI Whisper（已安装，免费离线）',
    },
    'local-whisper-cpp': {
      available: Boolean(whisperCliBin),
      bin: whisperCliBin,
      label: '本地 whisper.cpp CLI（免费离线）',
    },
  }
}

/**
 * Parse a standard PCM16 WAV buffer metadata (sampleRate, channels, dataOffset, dataBytes).
 */
export function parseWavHeader(buf) {
  if (!buf || buf.length < 44) return null
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null
  let offset = 12
  let channels = 1
  let sampleRate = 16000
  let bitsPerSample = 16
  let dataOffset = -1
  let dataBytes = 0
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4)
    const chunkSize = buf.readUInt32LE(offset + 4)
    const bodyStart = offset + 8
    if (chunkId === 'fmt ' && bodyStart + 16 <= buf.length) {
      channels = buf.readUInt16LE(bodyStart + 2)
      sampleRate = buf.readUInt32LE(bodyStart + 4)
      bitsPerSample = buf.readUInt16LE(bodyStart + 14)
    } else if (chunkId === 'data') {
      dataOffset = bodyStart
      dataBytes = Math.min(chunkSize, buf.length - bodyStart)
      break
    }
    offset = bodyStart + chunkSize + (chunkSize % 2)
  }
  if (dataOffset < 0 || bitsPerSample !== 16 || sampleRate <= 0 || channels <= 0) return null
  const bytesPerFrame = channels * 2
  const totalFrames = Math.floor(dataBytes / bytesPerFrame)
  const durationMs = Math.round((totalFrames / sampleRate) * 1000)
  return { channels, sampleRate, bitsPerSample, dataOffset, dataBytes, bytesPerFrame, durationMs }
}

/**
 * Compute normalized RMS [0..1] for a time range [startMs, endMs] in a PCM16 WAV buffer.
 */
export function computeWavWindowRms(buf, header, startMs, endMs) {
  if (!buf || !header) return 0
  const sFrame = Math.max(0, Math.floor((startMs / 1000) * header.sampleRate))
  const eFrame = Math.min(
    Math.floor(header.dataBytes / header.bytesPerFrame),
    Math.max(sFrame + 1, Math.ceil((endMs / 1000) * header.sampleRate)),
  )
  if (eFrame <= sFrame) return 0
  // Subsample large windows to keep calculation instant (<1ms)
  const frameCount = eFrame - sFrame
  const step = Math.max(1, Math.floor(frameCount / 4000))
  let sumSq = 0
  let n = 0
  for (let f = sFrame; f < eFrame; f += step) {
    const pos = header.dataOffset + f * header.bytesPerFrame
    if (pos + 2 > buf.length) break
    const sample = buf.readInt16LE(pos) / 32768
    sumSq += sample * sample
    n += 1
  }
  return n > 0 ? Math.sqrt(sumSq / n) : 0
}

/**
 * Check whether a WAV file has meaningful speech energy (vs silence).
 */
export async function analyzeWavActivity(wavPath) {
  if (!wavPath) return { exists: false, active: false, rms: 0, durationMs: 0 }
  try {
    const buf = await readFile(wavPath)
    const header = parseWavHeader(buf)
    if (!header || header.durationMs <= 0) {
      return { exists: true, active: false, rms: 0, durationMs: 0 }
    }
    const rms = computeWavWindowRms(buf, header, 0, header.durationMs)
    return { exists: true, active: rms > 0.0025, rms, durationMs: header.durationMs, buf, header }
  } catch {
    return { exists: false, active: false, rms: 0, durationMs: 0 }
  }
}

/**
 * Probe media duration in milliseconds using ffprobe, with WAV header fallback.
 */
export async function probeAudioDurationMs(filePath) {
  const ffprobe = await findFfprobe()
  if (ffprobe) {
    try {
      const { stdout } = await execFileAsync(
        ffprobe,
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
        { timeout: 15000 },
      )
      const sec = Number.parseFloat(stdout.trim())
      if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000)
    } catch {
      // fallback to wav header
    }
  }
  if (extname(filePath).toLowerCase() === '.wav') {
    const buf = await readFile(filePath).catch(() => null)
    const header = parseWavHeader(buf)
    if (header) return header.durationMs
  }
  return 0
}

/**
 * Mix mic + system tracks (or convert single track) into a compact M4A for playback & archival.
 */
export async function compressTracksToM4a({ micPath = '', systemPath = '', sourcePath = '', outputM4aPath }) {
  const ffmpeg = await findFfmpeg()
  if (!ffmpeg) throw Error('未检测到 ffmpeg，无法压制或转换音频文件')
  await mkdir(join(outputM4aPath, '..'), { recursive: true })

  const micExists = micPath ? await stat(micPath).then((s) => s.size > 44).catch(() => false) : false
  const sysExists = systemPath ? await stat(systemPath).then((s) => s.size > 44).catch(() => false) : false

  let args
  if (micExists && sysExists) {
    args = [
      '-y',
      '-i',
      micPath,
      '-i',
      systemPath,
      '-filter_complex',
      '[0:a]aresample=16000,aformat=channel_layouts=mono[a0];[1:a]aresample=16000,aformat=channel_layouts=mono[a1];[a0][a1]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95[out]',
      '-map',
      '[out]',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-movflags',
      '+faststart',
      outputM4aPath,
    ]
  } else {
    const input = sourcePath || (micExists ? micPath : sysExists ? systemPath : '')
    if (!input) throw Error('没有找到可用的录音轨道文件')
    args = [
      '-y',
      '-i',
      input,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-movflags',
      '+faststart',
      outputM4aPath,
    ]
  }

  await execFileAsync(ffmpeg, args, { timeout: 10 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 })
  const durationMs = await probeAudioDurationMs(outputM4aPath)
  const info = await stat(outputM4aPath)
  return { path: outputM4aPath, durationMs, bytes: info.size }
}

/**
 * Parse ffmpeg silencedetect stderr output into active speech segments `[origStartMs, origEndMs]`.
 */
export function buildActiveSegmentsFromSilenceLog(stderrText, totalDurationMs, { paddingMs = 350, minGapMs = 3000 } = {}) {
  if (!totalDurationMs || totalDurationMs <= 0) return []
  const silences = []
  let currentStart = null
  for (const line of String(stderrText || '').split(/\r?\n/)) {
    const startMatch = /silence_start:\s*([0-9.]+)/.exec(line)
    if (startMatch) {
      currentStart = Math.round(Number.parseFloat(startMatch[1]) * 1000)
      continue
    }
    const endMatch = /silence_end:\s*([0-9.]+)/.exec(line)
    if (endMatch) {
      const endMs = Math.round(Number.parseFloat(endMatch[1]) * 1000)
      const startMs = currentStart ?? 0
      currentStart = null
      if (endMs - startMs >= minGapMs) {
        silences.push([Math.max(0, startMs), Math.min(totalDurationMs, endMs)])
      }
    }
  }
  if (currentStart !== null && totalDurationMs - currentStart >= minGapMs) {
    silences.push([Math.max(0, currentStart), totalDurationMs])
  }
  if (!silences.length) {
    return [{ origStartMs: 0, origEndMs: totalDurationMs, trimmedStartMs: 0, trimmedEndMs: totalDurationMs }]
  }

  const rawSpeech = []
  let cursor = 0
  for (const [sStart, sEnd] of silences) {
    const segStart = Math.max(0, cursor - paddingMs)
    const segEnd = Math.min(totalDurationMs, sStart + paddingMs)
    if (segEnd - segStart > 200) {
      rawSpeech.push([segStart, segEnd])
    }
    cursor = sEnd
  }
  if (totalDurationMs - cursor > 200) {
    rawSpeech.push([Math.max(0, cursor - paddingMs), totalDurationMs])
  }

  // Merge overlapping/adjacent segments after padding
  const merged = []
  for (const [s, e] of rawSpeech) {
    if (!merged.length || s > merged[merged.length - 1][1] + 250) {
      merged.push([s, e])
    } else {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e)
    }
  }

  let trimmedCursor = 0
  return merged.map(([origStartMs, origEndMs]) => {
    const len = origEndMs - origStartMs
    const entry = {
      origStartMs,
      origEndMs,
      trimmedStartMs: trimmedCursor,
      trimmedEndMs: trimmedCursor + len,
    }
    trimmedCursor += len
    return entry
  })
}

/**
 * Remap a timestamp on the silence-trimmed timeline back to the exact original recording timestamp.
 */
export function remapTrimmedTimeMs(trimmedMs, segmentMap) {
  if (!Array.isArray(segmentMap) || !segmentMap.length) return Math.max(0, Math.round(trimmedMs))
  const t = Math.max(0, trimmedMs)
  for (const seg of segmentMap) {
    if (t >= seg.trimmedStartMs && t <= seg.trimmedEndMs) {
      return Math.round(seg.origStartMs + (t - seg.trimmedStartMs))
    }
  }
  const last = segmentMap[segmentMap.length - 1]
  if (t > last.trimmedEndMs) return last.origEndMs
  return segmentMap[0].origStartMs
}

/**
 * Detect silence & optionally strip dead-air (>3s silence) before cloud upload, preserving exact timestamp mapping.
 */
export async function prepareAudioForCloud(audioPath, workDir, { trimSilence = true, minSilenceSec = 3.0 } = {}) {
  const ffmpeg = await findFfmpeg()
  if (!ffmpeg) throw Error('未检测到 ffmpeg，无法准备转写音频')
  const totalDurationMs = await probeAudioDurationMs(audioPath)
  if (!totalDurationMs) {
    throw Error('无法读取音频时长，请确认音频文件有效')
  }

  let segmentMap = [{ origStartMs: 0, origEndMs: totalDurationMs, trimmedStartMs: 0, trimmedEndMs: totalDurationMs }]
  let effectiveInputPath = audioPath
  let billableDurationMs = totalDurationMs

  if (trimSilence && totalDurationMs > 10_000) {
    try {
      const { stderr } = await execFileAsync(
        ffmpeg,
        ['-i', audioPath, '-af', `silencedetect=noise=-42dB:d=${minSilenceSec}`, '-f', 'null', '-'],
        { timeout: 5 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 },
      )
      const activeSegments = buildActiveSegmentsFromSilenceLog(stderr, totalDurationMs, {
        minGapMs: Math.round(minSilenceSec * 1000),
      })
      const activeTotalMs = activeSegments.reduce((acc, s) => acc + (s.origEndMs - s.origStartMs), 0)
      // Only spend time re-encoding trimmed audio if we actually save >= 5% or >= 15s (and keep audio if all silent)
      if (activeSegments.length > 0 && activeTotalMs > 1000 && totalDurationMs - activeTotalMs >= 5000) {
        const trimmedPath = join(workDir, 'trimmed.mp3')
        const filterParts = activeSegments.map(
          (seg, idx) =>
            `[0:a]atrim=start=${(seg.origStartMs / 1000).toFixed(3)}:end=${(seg.origEndMs / 1000).toFixed(3)},asetpts=PTS-STARTPTS[s${idx}]`,
        )
        const concatIn = activeSegments.map((_, idx) => `[s${idx}]`).join('')
        const filterComplex = `${filterParts.join(';')};${concatIn}concat=n=${activeSegments.length}:v=0:a=1[out]`
        await execFileAsync(
          ffmpeg,
          ['-y', '-i', audioPath, '-filter_complex', filterComplex, '-map', '[out]', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '64k', trimmedPath],
          { timeout: 10 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 },
        )
        effectiveInputPath = trimmedPath
        segmentMap = activeSegments
        billableDurationMs = activeTotalMs
      }
    } catch {
      // Fallback to untrimmed original audio
    }
  }

  // Split into <= 20 min 16kHz mono MP3 chunks for reliable Base64 Flash upload
  const chunkDurMs = MAX_DOUBAO_CHUNK_SEC * 1000
  const chunks = []
  const chunkCount = Math.max(1, Math.ceil(billableDurationMs / chunkDurMs))
  for (let i = 0; i < chunkCount; i++) {
    const startMs = i * chunkDurMs
    const endMs = Math.min(billableDurationMs, (i + 1) * chunkDurMs)
    const chunkPath = join(workDir, `chunk-${String(i).padStart(3, '0')}.mp3`)
    const args = [
      '-y',
      '-ss',
      (startMs / 1000).toFixed(3),
      '-t',
      ((endMs - startMs) / 1000).toFixed(3),
      '-i',
      effectiveInputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '64k',
      chunkPath,
    ]
    await execFileAsync(ffmpeg, args, { timeout: 5 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 })
    chunks.push({ index: i, path: chunkPath, format: 'mp3', trimmedOffsetMs: startMs, durationMs: endMs - startMs })
  }

  return {
    totalDurationMs,
    billableDurationMs,
    trimmedSavedMs: Math.max(0, totalDurationMs - billableDurationMs),
    segmentMap,
    chunks,
  }
}

/**
 * Call Doubao BigModel Flash File ASR API for a single prepared audio chunk.
 */
export async function callDoubaoFlashChunk({
  audioPath,
  format = 'mp3',
  credentials,
  hotwords = [],
  language = '',
  enableSpeakerInfo = true,
  enableDdc = true,
  fetchImpl = globalThis.fetch,
}) {
  if (!credentials?.configured) {
    throw Error('尚未配置豆包语音识别 API 密钥（请在「会议语音 → 转写设置」或 .env 中配置 VOLC_ASR_APP_KEY + VOLC_ASR_ACCESS_KEY 或 VOLC_ASR_API_KEY）')
  }
  const bytes = await readFile(audioPath)
  const audioB64 = bytes.toString('base64')
  const headers = {
    'Content-Type': 'application/json',
    'X-Api-Resource-Id': credentials.resourceId || DOUBAO_DEFAULT_RESOURCE_ID,
    'X-Api-Request-Id': randomUUID(),
    'X-Api-Sequence': '-1',
  }
  if (credentials.appKey && credentials.accessKey) {
    headers['X-Api-App-Key'] = credentials.appKey
    headers['X-Api-Access-Key'] = credentials.accessKey
  } else if (credentials.apiKey) {
    headers['X-Api-Key'] = credentials.apiKey
  }

  const reqObj = {
    model_name: 'bigmodel',
    enable_itn: true,
    enable_punc: true,
    enable_ddc: Boolean(enableDdc),
    enable_speaker_info: Boolean(enableSpeakerInfo),
    show_utterances: true,
  }
  const cleanHotwords = (Array.isArray(hotwords) ? hotwords : [])
    .map((w) => String(w || '').trim())
    .filter(Boolean)
    .slice(0, 100)
  if (cleanHotwords.length) {
    reqObj.corpus = {
      context: JSON.stringify({ hotwords: cleanHotwords.map((word) => ({ word })) }),
    }
  }

  const audioObj = {
    format,
    data: audioB64,
  }
  if (language) audioObj.language = language

  const body = {
    user: { uid: 'siling-meeting-workspace' },
    audio: audioObj,
    request: reqObj,
  }

  const response = await fetchImpl(credentials.endpoint || DOUBAO_FLASH_ENDPOINT, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })

  const apiCode = response.headers?.get?.('X-Api-Status-Code') || response.headers?.get?.('x-api-status-code') || ''
  const apiMsg = response.headers?.get?.('X-Api-Message') || response.headers?.get?.('x-api-message') || ''
  const text = await response.text()
  let data = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    data = { raw: text }
  }

  if (!response.ok) {
    throw Error(`豆包语音识别 HTTP ${response.status}：${apiMsg || data.message || text.slice(0, 200)}`)
  }
  // 20000003 = silent audio (valid empty result)
  if (apiCode && apiCode !== '20000000' && apiCode !== '20000003') {
    throw Error(`豆包语音识别返回错误 (${apiCode})：${apiMsg || data.message || '请检查账号权限与资源包 volc.bigasr.auc_turbo'}`)
  }
  if (apiCode === '20000003') {
    return { text: '', utterances: [] }
  }

  const result = data.result || data
  const rawUtterances = Array.isArray(result.utterances) ? result.utterances : []
  const utterances = rawUtterances
    .map((u) => {
      const startMs = Math.max(0, Math.round(Number(u.start_time ?? u.startTime ?? 0)))
      const endMs = Math.max(startMs, Math.round(Number(u.end_time ?? u.endTime ?? startMs)))
      const rawSpeaker = u.additions?.speaker ?? u.speaker ?? ''
      const speakerId = rawSpeaker ? `spk_${String(rawSpeaker).replace(/[^\w-]/g, '')}` : 'spk_1'
      return {
        startMs,
        endMs,
        speakerId,
        text: String(u.text || '').trim(),
      }
    })
    .filter((u) => u.text)

  if (!utterances.length && typeof result.text === 'string' && result.text.trim()) {
    utterances.push({
      startMs: 0,
      endMs: Math.round(Number(data.audio_info?.duration ?? 0)),
      speakerId: 'spk_1',
      text: result.text.trim(),
    })
  }
  return { text: result.text || utterances.map((u) => u.text).join(''), utterances }
}

/**
 * Run local offline Whisper / MLX-Whisper / custom CLI and return normalized utterances.
 */
export async function runLocalOfflineAsr({
  audioPath,
  engine = 'local-whisper',
  model = 'small',
  language = 'zh',
  hotwords = [],
  customCommand = '',
  workDir,
}) {
  const engines = await detectLocalAsrEngines()
  const promptText = (Array.isArray(hotwords) ? hotwords : [])
    .map((w) => String(w || '').trim())
    .filter(Boolean)
    .slice(0, 40)
    .join('、')

  let targetEngine = engine
  if (targetEngine === 'local-auto') {
    targetEngine = engines['local-mlx-whisper'].available
      ? 'local-mlx-whisper'
      : engines['local-whisper'].available
        ? 'local-whisper'
        : engines['local-whisper-cpp'].available
          ? 'local-whisper-cpp'
          : 'local-whisper'
  }

  const outDir = join(workDir, 'local-asr-out')
  await mkdir(outDir, { recursive: true })

  if (targetEngine === 'local-mlx-whisper') {
    const bin = engines['local-mlx-whisper'].bin
    if (!bin) throw Error('未检测到 mlx_whisper，请先执行 pip install mlx-whisper 或切换为本地 Whisper')
    const mlxModel = model.includes('/') ? model : `mlx-community/whisper-${model || 'small'}-mlx`
    const args = [
      audioPath,
      '--model',
      mlxModel,
      '--output-format',
      'json',
      '--output-dir',
      outDir,
      '--condition-on-previous-text',
      'True',
    ]
    if (language && language !== 'auto') args.push('--language', language)
    if (promptText) args.push('--initial-prompt', promptText)
    await execFileAsync(bin, args, { timeout: 60 * 60 * 1000, maxBuffer: 20 * 1024 * 1024 })
    const jsonPath = join(outDir, `${basename(audioPath, extname(audioPath))}.json`)
    return parseWhisperJsonOutput(jsonPath, targetEngine, mlxModel)
  }

  if (targetEngine === 'local-whisper') {
    const bin = engines['local-whisper'].bin
    if (!bin) throw Error('未检测到本地 whisper 命令（/opt/homebrew/bin/whisper），请先安装或切换到豆包 API')
    const whisperModel = model || 'small'
    const args = [
      audioPath,
      '--model',
      whisperModel,
      '--output_format',
      'json',
      '--output_dir',
      outDir,
      '--fp16',
      'False',
    ]
    if (language && language !== 'auto') args.push('--language', language)
    if (promptText) args.push('--initial_prompt', promptText)
    await execFileAsync(bin, args, { timeout: 60 * 60 * 1000, maxBuffer: 20 * 1024 * 1024 })
    const jsonPath = join(outDir, `${basename(audioPath, extname(audioPath))}.json`)
    return parseWhisperJsonOutput(jsonPath, targetEngine, whisperModel)
  }

  if (targetEngine === 'local-whisper-cpp') {
    const bin = engines['local-whisper-cpp'].bin
    if (!bin) throw Error('未检测到 whisper-cli，请检查安装路径')
    const outPrefix = join(outDir, 'result')
    const args = ['-f', audioPath, '-oj', '-of', outPrefix]
    if (model) args.push('-m', model)
    if (language && language !== 'auto') args.push('-l', language)
    await execFileAsync(bin, args, { timeout: 60 * 60 * 1000, maxBuffer: 20 * 1024 * 1024 })
    const raw = JSON.parse(await readFile(`${outPrefix}.json`, 'utf8'))
    const items = Array.isArray(raw.transcription) ? raw.transcription : []
    const utterances = items
      .map((seg, idx) => ({
        id: `u-${String(idx + 1).padStart(4, '0')}`,
        startMs: Number(seg.offsets?.from ?? 0),
        endMs: Number(seg.offsets?.to ?? 0),
        track: 'file',
        speakerId: 'spk_1',
        text: String(seg.text || '').trim(),
      }))
      .filter((u) => u.text)
    return { engine: targetEngine, model: model || 'whisper.cpp', utterances }
  }

  if (targetEngine === 'local-command') {
    if (!customCommand || !customCommand.trim()) {
      throw Error('自定义本地转写命令为空，请在设置中配置命令模板（使用 {audio} 与 {output} 占位符）')
    }
    const outputJson = join(outDir, 'custom-asr.json')
    const cmd = customCommand.replaceAll('{audio}', `"${audioPath}"`).replaceAll('{output}', `"${outputJson}"`)
    await execFileAsync('/bin/zsh', ['-lc', cmd], { timeout: 60 * 60 * 1000, maxBuffer: 20 * 1024 * 1024 })
    const raw = JSON.parse(await readFile(outputJson, 'utf8'))
    const list = Array.isArray(raw.utterances) ? raw.utterances : Array.isArray(raw.segments) ? raw.segments : []
    const utterances = list
      .map((u, idx) => ({
        id: `u-${String(idx + 1).padStart(4, '0')}`,
        startMs: Math.round(u.startMs ?? Number(u.start ?? 0) * 1000),
        endMs: Math.round(u.endMs ?? Number(u.end ?? 0) * 1000),
        track: u.track || 'file',
        speakerId: u.speakerId || u.speaker || 'spk_1',
        text: String(u.text || '').trim(),
      }))
      .filter((u) => u.text)
    return { engine: 'local-command', model: 'custom', utterances }
  }

  throw Error('不支持的本地转写引擎：' + targetEngine)
}

async function parseWhisperJsonOutput(jsonPath, engine, model) {
  const raw = JSON.parse(await readFile(jsonPath, 'utf8'))
  const segments = Array.isArray(raw.segments) ? raw.segments : []
  const utterances = segments
    .map((seg, idx) => ({
      id: `u-${String(idx + 1).padStart(4, '0')}`,
      startMs: Math.max(0, Math.round(Number(seg.start ?? 0) * 1000)),
      endMs: Math.max(0, Math.round(Number(seg.end ?? 0) * 1000)),
      track: 'file',
      speakerId: 'spk_1',
      text: String(seg.text || '').trim(),
    }))
    .filter((u) => u.text)
  return { engine, model, language: raw.language || 'zh', utterances }
}

/**
 * Attribute speaker ('me' vs remote diarized speaker) using zero-cost local RMS comparison
 * between synchronized mic.wav and system.wav.
 */
export async function applyDualTrackEnergyAttribution(utterances, { micPath = '', systemPath = '' } = {}) {
  const [micInfo, sysInfo] = await Promise.all([analyzeWavActivity(micPath), analyzeWavActivity(systemPath)])
  if (!micInfo.active || !sysInfo.active) {
    // Single active source (e.g. offline in-person discussion on mic only): keep original diarization.
    return {
      applied: false,
      mode: micInfo.active ? 'mic-only' : sysInfo.active ? 'system-only' : 'mixed',
      utterances,
    }
  }
  const attributed = utterances.map((u) => {
    const micRms = computeWavWindowRms(micInfo.buf, micInfo.header, u.startMs, u.endMs)
    const sysRms = computeWavWindowRms(sysInfo.buf, sysInfo.header, u.startMs, u.endMs)
    if (micRms > 0.004 && micRms > sysRms * 1.35) {
      return { ...u, track: 'mic', speakerId: 'me' }
    }
    if (sysRms > 0.004) {
      return { ...u, track: 'system', speakerId: u.speakerId === 'me' ? 'spk_1' : u.speakerId || 'spk_1' }
    }
    return u
  })
  return { applied: true, mode: 'dual-track-energy', utterances: attributed }
}

/**
 * Deduplicate near-identical echo bleed utterances when running separate dual-track transcription.
 */
export function mergeDualTrackUtterances(micUtterances, sysUtterances) {
  const normText = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/[\s\p{P}]/gu, '')
  const filteredMic = micUtterances.filter((m) => {
    const mt = normText(m.text)
    if (!mt) return false
    return !sysUtterances.some((s) => {
      const overlap = Math.min(m.endMs, s.endMs) - Math.max(m.startMs, s.startMs)
      if (overlap < -800) return false
      const st = normText(s.text)
      return st && (st === mt || (mt.length >= 4 && st.includes(mt)))
    })
  })
  const merged = [
    ...filteredMic.map((u) => ({ ...u, track: 'mic', speakerId: 'me' })),
    ...sysUtterances.map((u) => ({ ...u, track: 'system', speakerId: u.speakerId === 'me' ? 'spk_1' : u.speakerId || 'spk_1' })),
  ].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  return merged.map((u, idx) => ({ ...u, id: `u-${String(idx + 1).padStart(4, '0')}` }))
}

export function buildDefaultSpeakerMap(utterances) {
  const speakers = {}
  let remoteIdx = 1
  for (const u of utterances) {
    const id = u.speakerId || 'spk_1'
    if (speakers[id]) continue
    if (id === 'me') {
      speakers[id] = '我'
    } else {
      speakers[id] = `参会人 ${remoteIdx++}`
    }
  }
  return speakers
}

export function estimateAsrCost({ engine, durationMs }) {
  const hours = Math.max(0, Number(durationMs || 0)) / 3_600_000
  if (engine === 'doubao-flash') {
    return {
      currency: 'CNY',
      unitPricePerHour: DOUBAO_PRICE_PER_HOUR_CNY,
      estimatedCostCny: Number((hours * DOUBAO_PRICE_PER_HOUR_CNY).toFixed(4)),
    }
  }
  return { currency: 'CNY', unitPricePerHour: 0, estimatedCostCny: 0 }
}

/**
 * High-level transcription pipeline supporting:
 * - `doubao-flash` (1x cost single-pass + optional silence trimming + local dual-track energy attribution, or separate dual-track mode)
 * - `local-whisper` / `local-mlx-whisper` / `local-whisper-cpp` / `local-command` / `local-auto`
 */
export async function transcribeMeetingAudio({
  libraryRoot,
  audioPath,
  micPath = '',
  systemPath = '',
  engine = 'doubao-flash',
  dualTrackMode = 'energy-1x', // 'energy-1x' | 'separate-tracks'
  trimSilence = true,
  localModel = 'small',
  language = 'zh',
  hotwords = [],
  savedConfig = {},
  fetchImpl = globalThis.fetch,
  onProgress = () => {},
}) {
  if (!audioPath) throw Error('缺少待转写的音频文件')
  const workDir = await mkdtemp(join(tmpdir(), 'siling-meeting-asr-'))
  try {
    const totalDurationMs = await probeAudioDurationMs(audioPath)
    if (engine === 'doubao-flash') {
      const credentials = await resolveDoubaoCredentials(libraryRoot, savedConfig)
      if (!credentials.configured) {
        throw Error('未配置豆包语音识别 API 密钥，请先在「转写设置」填写 App Key / Access Key 或 API Key，或切换为本地离线 Whisper 引擎')
      }

      const [micInfo, sysInfo] = await Promise.all([analyzeWavActivity(micPath), analyzeWavActivity(systemPath)])
      const runSeparate = dualTrackMode === 'separate-tracks' && micInfo.active && sysInfo.active

      if (runSeparate) {
        onProgress({ stage: 'prepare', message: '正在准备双轨音频并裁剪长静音…' })
        const micPrep = await prepareAudioForCloud(micPath, join(workDir, 'mic'), { trimSilence })
        const sysPrep = await prepareAudioForCloud(systemPath, join(workDir, 'sys'), { trimSilence })

        const micUtterances = []
        for (const [i, ch] of micPrep.chunks.entries()) {
          onProgress({ stage: 'transcribe', message: `正在转写「我」轨道（${i + 1}/${micPrep.chunks.length}）…` })
          const res = await callDoubaoFlashChunk({
            audioPath: ch.path,
            format: ch.format,
            credentials,
            hotwords,
            enableSpeakerInfo: false,
            fetchImpl,
          })
          for (const u of res.utterances) {
            micUtterances.push({
              ...u,
              startMs: remapTrimmedTimeMs(ch.trimmedOffsetMs + u.startMs, micPrep.segmentMap),
              endMs: remapTrimmedTimeMs(ch.trimmedOffsetMs + u.endMs, micPrep.segmentMap),
            })
          }
        }

        const sysUtterances = []
        for (const [i, ch] of sysPrep.chunks.entries()) {
          onProgress({ stage: 'transcribe', message: `正在转写「对方」轨道（${i + 1}/${sysPrep.chunks.length}）…` })
          const res = await callDoubaoFlashChunk({
            audioPath: ch.path,
            format: ch.format,
            credentials,
            hotwords,
            enableSpeakerInfo: true,
            fetchImpl,
          })
          for (const u of res.utterances) {
            sysUtterances.push({
              ...u,
              startMs: remapTrimmedTimeMs(ch.trimmedOffsetMs + u.startMs, sysPrep.segmentMap),
              endMs: remapTrimmedTimeMs(ch.trimmedOffsetMs + u.endMs, sysPrep.segmentMap),
            })
          }
        }

        const utterances = mergeDualTrackUtterances(micUtterances, sysUtterances)
        const billableDurationMs = micPrep.billableDurationMs + sysPrep.billableDurationMs
        return {
          engine: 'doubao-flash',
          model: credentials.resourceId,
          language: language || 'zh',
          durationMs: totalDurationMs,
          billableDurationMs,
          trimmedSavedMs: Math.max(0, totalDurationMs * 2 - billableDurationMs),
          dualTrackAttribution: 'separate-tracks',
          cost: estimateAsrCost({ engine: 'doubao-flash', durationMs: billableDurationMs }),
          speakers: buildDefaultSpeakerMap(utterances),
          utterances,
          transcribedAt: new Date().toISOString(),
        }
      }

      // Default 1x cost single-pass + optional silence trimming + local dual-track energy attribution
      onProgress({ stage: 'prepare', message: trimSilence ? '正在检测并裁剪长静音以节省费用…' : '正在准备上传音频…' })
      const prep = await prepareAudioForCloud(audioPath, workDir, { trimSilence })
      const rawUtterances = []
      for (const [i, ch] of prep.chunks.entries()) {
        onProgress({ stage: 'transcribe', message: `豆包 API 转写中（第 ${i + 1}/${prep.chunks.length} 段）…` })
        const res = await callDoubaoFlashChunk({
          audioPath: ch.path,
          format: ch.format,
          credentials,
          hotwords,
          enableSpeakerInfo: true,
          fetchImpl,
        })
        for (const u of res.utterances) {
          rawUtterances.push({
            ...u,
            startMs: remapTrimmedTimeMs(ch.trimmedOffsetMs + u.startMs, prep.segmentMap),
            endMs: remapTrimmedTimeMs(ch.trimmedOffsetMs + u.endMs, prep.segmentMap),
            track: 'file',
          })
        }
      }

      onProgress({ stage: 'attribute', message: '正在结合本地双轨能量区分发言人…' })
      const attributed = await applyDualTrackEnergyAttribution(rawUtterances, { micPath, systemPath })
      const utterances = attributed.utterances.map((u, idx) => ({
        ...u,
        id: `u-${String(idx + 1).padStart(4, '0')}`,
      }))

      return {
        engine: 'doubao-flash',
        model: credentials.resourceId,
        language: language || 'zh',
        durationMs: totalDurationMs,
        billableDurationMs: prep.billableDurationMs,
        trimmedSavedMs: prep.trimmedSavedMs,
        dualTrackAttribution: attributed.mode,
        cost: estimateAsrCost({ engine: 'doubao-flash', durationMs: prep.billableDurationMs }),
        speakers: buildDefaultSpeakerMap(utterances),
        utterances,
        transcribedAt: new Date().toISOString(),
      }
    }

    // Local offline ASR
    onProgress({ stage: 'transcribe', message: `正在使用本地离线引擎（${engine} / ${localModel}）转写…` })
    const localRes = await runLocalOfflineAsr({
      audioPath,
      engine,
      model: localModel,
      language,
      hotwords,
      customCommand: savedConfig?.local?.customCommand || '',
      workDir,
    })
    const attributed = await applyDualTrackEnergyAttribution(localRes.utterances, { micPath, systemPath })
    const utterances = attributed.utterances.map((u, idx) => ({
      ...u,
      id: `u-${String(idx + 1).padStart(4, '0')}`,
    }))
    return {
      engine: localRes.engine,
      model: localRes.model,
      language: localRes.language || language || 'zh',
      durationMs: totalDurationMs,
      billableDurationMs: 0,
      trimmedSavedMs: 0,
      dualTrackAttribution: attributed.mode,
      cost: { currency: 'CNY', unitPricePerHour: 0, estimatedCostCny: 0 },
      speakers: buildDefaultSpeakerMap(utterances),
      utterances,
      transcribedAt: new Date().toISOString(),
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}
