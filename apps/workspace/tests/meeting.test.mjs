import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerJournal } from '../workspace/notes/journal-host.mjs'
import { PromptRegistry } from '../workspace/library/prompts.mjs'
import {
  applyDualTrackEnergyAttribution,
  buildActiveSegmentsFromSilenceLog,
  callDoubaoFlashChunk,
  mergeDualTrackUtterances,
  parseWavHeader,
  remapTrimmedTimeMs,
} from '../workspace/capture/meeting-asr.mjs'
import { MeetingAudioStorage, parseDiskutilPlistUuid } from '../workspace/capture/meeting-storage.mjs'
import { formatTranscriptMarkdown, registerMeeting } from '../workspace/capture/meeting.mjs'

/**
 * Generate a valid 16kHz mono PCM16 WAV file with sine tone in activeRanges `[[startSec, endSec, amp], ...]`.
 */
function makeSyntheticWav(durationSec, activeRanges = [], sampleRate = 16000) {
  const totalFrames = Math.round(durationSec * sampleRate)
  const dataBytes = totalFrames * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)

  for (const [sSec, eSec, amp = 0.35, freq = 440] of activeRanges) {
    const startF = Math.max(0, Math.floor(sSec * sampleRate))
    const endF = Math.min(totalFrames, Math.floor(eSec * sampleRate))
    for (let f = startF; f < endF; f++) {
      const sample = Math.sin((2 * Math.PI * freq * f) / sampleRate) * amp
      buf.writeInt16LE(Math.round(sample * 32767), 44 + f * 2)
    }
  }
  return buf
}

test('MeetingAudioStorage archives directly to mounted external drive and migrates pending local files upon reconnect', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'siling-meeting-storage-')))
  t.after(() => rm(base, { recursive: true, force: true }))

  const root = join(base, 'repo')
  const extMount = join(base, 'PSSD')
  const extDest = join(extMount, 'LibraryArchive')
  await mkdir(root, { recursive: true })
  await mkdir(extDest, { recursive: true })

  let mounted = true
  const storage = new MeetingAudioStorage(root, {
    externalConfig: { mount: extMount, destination: extDest, volume_uuid: 'UUID-TEST-1' },
    probeVolume: async (cfg) =>
      mounted
        ? { configured: true, available: true, mount: cfg.mount, volumeName: 'PSSD', destination: cfg.destination, volumeUuid: cfg.volume_uuid, reason: '' }
        : { configured: true, available: false, mount: cfg.mount, volumeName: 'PSSD', destination: cfg.destination, volumeUuid: cfg.volume_uuid, reason: '外置盘未挂载' },
  })

  // 1. Mounted: writes directly to external drive & removes temp source
  const src1 = join(base, 'tmp1.m4a')
  await writeFile(src1, Buffer.from('FAKE_M4A_BYTES_MOUNTED'))
  const entry1 = await storage.placeAudioFile('meeting-ext-1', src1, 'recording.m4a', {
    preferExternal: true,
    removeSource: true,
  })
  assert.equal(entry1.location, 'external')
  assert.equal(entry1.localPath, '')
  assert.ok(entry1.externalPath.startsWith(extDest))
  assert.equal(await stat(src1).catch(() => null), null)
  const resolvedMounted = await storage.resolveAudioEntry(entry1, { forceProbe: true })
  assert.equal(resolvedMounted.available, true)
  assert.equal(resolvedMounted.path, entry1.externalPath)

  // 2. Unplug drive: external entry reports offline cleanly; new recording falls back to local_pending_offload
  mounted = false
  const resolvedOffline = await storage.resolveAudioEntry(entry1, { forceProbe: true })
  assert.equal(resolvedOffline.available, false)
  assert.equal(resolvedOffline.offline, true)
  assert.match(resolvedOffline.reason, /外置盘/)

  const src2 = join(base, 'tmp2.m4a')
  await writeFile(src2, Buffer.from('FAKE_M4A_BYTES_PENDING_OFFLOAD'))
  const entry2 = await storage.placeAudioFile('meeting-local-2', src2, 'recording.m4a', {
    preferExternal: true,
    removeSource: true,
  })
  assert.equal(entry2.location, 'local_pending_offload')
  assert.ok(entry2.localPath)
  assert.equal(entry2.externalPath, '')

  // 3. Plug drive back in: migrateAllPending verifies SHA-256, migrates pending meeting, skips recording meeting
  mounted = true
  const meetings = [
    { id: 'meeting-local-2', title: '待迁移会议', status: 'recorded', audioFiles: { recording: entry2 } },
    { id: 'meeting-active-3', title: '录音中跳过', status: 'recording', audioFiles: { recording: entry2 } },
  ]
  const persisted = new Map()
  const mig = await storage.migrateAllPending(meetings, async (id, updatedFiles) => {
    persisted.set(id, updatedFiles)
  })
  assert.equal(mig.available, true)
  assert.equal(mig.migratedMeetings, 1)
  assert.equal(mig.migratedFiles, 1)
  assert.equal(persisted.has('meeting-active-3'), false)
  const updatedEntry2 = persisted.get('meeting-local-2').recording
  assert.equal(updatedEntry2.location, 'external')
  assert.equal(updatedEntry2.sha256, entry2.sha256)
  assert.equal(await stat(entry2.localPath).catch(() => null), null)
  assert.equal((await readFile(updatedEntry2.externalPath, 'utf8')), 'FAKE_M4A_BYTES_PENDING_OFFLOAD')

  // Verify diskutil plist UUID parsing helper
  const samplePlist = `<plist><dict><key>VolumeUUID</key><string>84FEB0B4-8762-3A12-A654-04DD76C8DC93</string></dict></plist>`
  assert.equal(parseDiskutilPlistUuid(samplePlist), '84FEB0B4-8762-3A12-A654-04DD76C8DC93')
})

test('Silence trimming remaps timestamps accurately, dual-track RMS attributes speakers at 1x cost, and Doubao Flash client validates payload', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'siling-meeting-asr-')))
  t.after(() => rm(base, { recursive: true, force: true }))

  // 1. Silence trimming map & exact timestamp restoration
  const ffmpegLog = [
    '[silencedetect @ 0x1] silence_start: 10.0',
    '[silencedetect @ 0x1] silence_end: 30.0 | silence_duration: 20.0',
    '[silencedetect @ 0x1] silence_start: 50.0',
    '[silencedetect @ 0x1] silence_end: 65.0 | silence_duration: 15.0',
  ].join('\n')
  const segs = buildActiveSegmentsFromSilenceLog(ffmpegLog, 80_000, { paddingMs: 0, minGapMs: 3000 })
  assert.equal(segs.length, 3)
  assert.equal(remapTrimmedTimeMs(5_000, segs), 5_000)
  assert.equal(remapTrimmedTimeMs(15_000, segs), 35_000)
  assert.equal(remapTrimmedTimeMs(35_000, segs), 70_000)

  // 2. Dual-track RMS energy speaker attribution (mic active 0-2s, system active 2-4s)
  const micPath = join(base, 'mic.wav')
  const sysPath = join(base, 'system.wav')
  await writeFile(micPath, makeSyntheticWav(4.0, [[0.1, 1.9, 0.4, 440]]))
  await writeFile(sysPath, makeSyntheticWav(4.0, [[2.1, 3.9, 0.4, 660]]))

  const parsedHeader = parseWavHeader(await readFile(micPath))
  assert.equal(parsedHeader.sampleRate, 16000)
  assert.equal(parsedHeader.durationMs, 4000)

  const attributed = await applyDualTrackEnergyAttribution(
    [
      { startMs: 200, endMs: 1800, speakerId: 'spk_1', text: '我认为先在 341 任务上跑通闭环' },
      { startMs: 2200, endMs: 3800, speakerId: 'spk_2', text: '同意，同时把 41 题留出来做最终确认' },
    ],
    { micPath, systemPath: sysPath },
  )
  assert.equal(attributed.applied, true)
  assert.equal(attributed.utterances[0].speakerId, 'me')
  assert.equal(attributed.utterances[0].track, 'mic')
  assert.equal(attributed.utterances[1].speakerId, 'spk_2')
  assert.equal(attributed.utterances[1].track, 'system')

  // 3. Echo bleed dedup when merging separate dual-track runs
  const merged = mergeDualTrackUtterances(
    [
      { startMs: 1000, endMs: 2500, text: '先跑通验证器接口' },
      { startMs: 5000, endMs: 6500, text: '同意，同时把 41 题留出来' }, // echo from speaker
    ],
    [{ startMs: 4900, endMs: 6600, speakerId: 'spk_1', text: '同意，同时把 41 题留出来做最终确认' }],
  )
  assert.equal(merged.length, 2)
  assert.equal(merged[0].speakerId, 'me')
  assert.equal(merged[1].speakerId, 'spk_1')

  // 4. Doubao Flash HTTP payload & headers verification
  let capturedReq = null
  const res = await callDoubaoFlashChunk({
    audioPath: micPath,
    format: 'wav',
    credentials: {
      configured: true,
      appKey: 'APP_123',
      accessKey: 'TOKEN_456',
      resourceId: 'volc.bigasr.auc_turbo',
      endpoint: 'https://mock.volc.local/flash',
    },
    hotwords: ['Harness', 'UniRUA'],
    fetchImpl: async (url, init) => {
      capturedReq = { url, headers: init.headers, body: JSON.parse(init.body) }
      return new Response(
        JSON.stringify({
          result: {
            text: '我们先对齐 Harness 接口。',
            utterances: [
              { start_time: 1200, end_time: 3600, text: '我们先对齐 Harness 接口。', additions: { speaker: '1' } },
            ],
          },
        }),
        { status: 200, headers: { 'X-Api-Status-Code': '20000000' } },
      )
    },
  })
  assert.equal(capturedReq.headers['X-Api-App-Key'], 'APP_123')
  assert.equal(capturedReq.headers['X-Api-Access-Key'], 'TOKEN_456')
  assert.equal(capturedReq.headers['X-Api-Resource-Id'], 'volc.bigasr.auc_turbo')
  assert.equal(capturedReq.body.request.enable_speaker_info, true)
  assert.equal(capturedReq.body.request.enable_ddc, true)
  assert.match(capturedReq.body.request.corpus.context, /Harness/)
  assert.equal(res.utterances.length, 1)
  assert.equal(res.utterances[0].speakerId, 'spk_1')
})

test('registerMeeting handles native recording lifecycle, upload + Range streaming, markers, Agent proposal, and archive into journal with attachments', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'siling-meeting-e2e-')))
  t.after(() => rm(base, { recursive: true, force: true }))

  const root = join(base, 'repo')
  const extMount = join(base, 'PSSD')
  const extDest = join(extMount, 'ExternalLibrary')
  await mkdir(join(root, '具身学习日志/专题笔记'), { recursive: true })
  await mkdir(join(root, '普通笔记/专题笔记'), { recursive: true })
  await mkdir(extDest, { recursive: true })

  const routes = {}
  const contexts = {}
  const tools = {}
  const mockCtx = {
    connection: { fetch: { register: (r) => { routes[r.path] = r } } },
    systemPrompt: { context: (c) => { contexts[c.name] = c } },
    tools: { register: (tool) => { tools[tool.name] = tool } },
  }
  const papers = { root }
  const belongs = (s) => s?.cwd === root
  const scope = (s) => s
  const prompts = new PromptRegistry(root)
  const embodiedJournal = registerJournal(mockCtx, papers, belongs, scope, { prompts })
  const generalNotes = registerJournal(mockCtx, papers, belongs, scope, {
    folder: '普通笔记',
    label: '普通笔记',
    apiPath: '/api/siling.notes',
    assetPath: '/api/siling.notes-asset',
    sessionPrefix: 'siling-notes-',
    contextName: 'siling:notes',
    contextOrder: 128,
    toolName: 'siling_notes',
    chatPromptId: 'notes.chat',
    prompts,
  })

  // Mock native bridge that creates real synthetic dual-track WAV files on stop
  let mockBridgeState = { reachable: true, ok: true, state: 'idle', meetingId: '', mode: 'dual', elapsedMs: 0 }
  let mockOutputDir = ''
  const mockBridge = {
    async getStatus() { return { ...mockBridgeState } },
    async start({ meetingId, mode, outputDir }) {
      mockOutputDir = outputDir
      mockBridgeState = { reachable: true, ok: true, state: 'recording', meetingId, mode, elapsedMs: 3200, micLevel: 0.2, systemLevel: 0.15 }
      return { ...mockBridgeState }
    },
    async pause() { mockBridgeState.state = 'paused'; return { ...mockBridgeState } },
    async resume() { mockBridgeState.state = 'recording'; return { ...mockBridgeState } },
    async stop() {
      const micPath = join(mockOutputDir, 'mic.wav')
      const sysPath = join(mockOutputDir, 'system.wav')
      await writeFile(micPath, makeSyntheticWav(3.0, [[0.1, 1.4, 0.35, 440]]))
      await writeFile(sysPath, makeSyntheticWav(3.0, [[1.6, 2.9, 0.35, 660]]))
      const id = mockBridgeState.meetingId
      mockBridgeState = { reachable: true, ok: true, state: 'idle', meetingId: '', mode: 'dual', elapsedMs: 0 }
      return { reachable: true, ok: true, meetingId: id, mode: 'dual', durationMs: 3000, micPath, systemPath: sysPath }
    },
  }

  registerMeeting(mockCtx, papers, belongs, scope, {
    prompts,
    journals: { journal: embodiedJournal, notes: generalNotes },
    recorderBridge: mockBridge,
    externalConfig: { mount: extMount, destination: extDest, volume_uuid: 'UUID-E2E' },
    probeVolume: async (cfg) => ({
      configured: true,
      available: true,
      mount: cfg.mount,
      volumeName: 'PSSD',
      destination: cfg.destination,
      volumeUuid: cfg.volume_uuid,
      reason: '',
    }),
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          result: {
            utterances: [
              { start_time: 150, end_time: 1350, text: '本周优先打通 341 任务仿真接口。', additions: { speaker: '1' } },
              { start_time: 1650, end_time: 2850, text: '收到，同时保留 41 题作为留出确认集。', additions: { speaker: '2' } },
            ],
          },
        }),
        { status: 200, headers: { 'X-Api-Status-Code': '20000000' } },
      ),
  })

  const callMeeting = async (op, payload = {}) => {
    const res = await routes['/api/siling.meeting'].fetch(
      new Request('http://127.0.0.1/api/siling.meeting', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: 'ok', op, ...payload }),
      }),
    )
    return { status: res.status, data: await res.json() }
  }

  // 1. Configure Doubao credentials securely (must not echo raw key back)
  const cfgRes = await callMeeting('config', {
    config: {
      engine: 'doubao-flash',
      trimSilence: false,
      doubao: { appKey: 'APP_SECRET_999', accessKey: 'TOK_SECRET_888' },
    },
  })
  assert.equal(cfgRes.status, 200)
  assert.equal(cfgRes.data.config.doubao.configured, true)
  assert.ok(!JSON.stringify(cfgRes.data).includes('APP_SECRET_999'))

  // 2. Start dual-track recording -> drop timestamp marker -> stop -> verify external drive archive
  const started = await callMeeting('startRecord', { title: 'RSI 路线同步会', mode: 'dual' })
  assert.equal(started.status, 200)
  const mid = started.data.meeting.id

  const marked = await callMeeting('addMarker', { meetingId: mid, timeMs: 1200, text: '决定先跑 341 任务' })
  assert.equal(marked.status, 200)
  assert.equal(marked.data.meeting.markers.length, 1)

  const stopped = await callMeeting('stopRecord', { meetingId: mid })
  assert.equal(stopped.status, 200, JSON.stringify(stopped.data))
  assert.equal(stopped.data.meeting.status, 'recorded')
  assert.equal(stopped.data.meeting.audioStatus.location, 'external')
  assert.equal(stopped.data.meeting.audioStatus.available, true)
  assert.ok(stopped.data.meeting.audioStatus.externalPath.startsWith(extDest))

  // 3. Audio streaming endpoint supports HTTP 206 Range requests
  const assetRes = await routes['/api/siling.meeting-asset'].fetch(
    new Request(`http://127.0.0.1/api/siling.meeting-asset?session=ok&id=${mid}`, {
      method: 'GET',
      headers: { Range: 'bytes=0-127' },
    }),
  )
  assert.equal(assetRes.status, 206)
  const chunk = Buffer.from(await assetRes.arrayBuffer())
  assert.equal(chunk.length, 128)

  // 4. Transcribe synchronously with mocked Doubao API + real dual-track RMS attribution
  const trans = await callMeeting('transcribe', { meetingId: mid, engine: 'doubao-flash', sync: true, trimSilence: false })
  assert.equal(trans.status, 200)
  assert.equal(trans.data.meeting.status, 'ready')
  assert.equal(trans.data.meeting.transcript.utterances.length, 2)
  assert.equal(trans.data.meeting.transcript.utterances[0].speakerId, 'me')
  assert.equal(trans.data.meeting.transcript.utterances[1].speakerId, 'spk_2')

  // Rename remote speaker
  const renamed = await callMeeting('renameSpeaker', { meetingId: mid, speakerId: 'spk_2', label: '沈怀明' })
  assert.equal(renamed.data.meeting.speakers.spk_2, '沈怀明')

  // 5. Verify Prompt override injection & Agent tool read_transcript + propose
  await prompts.saveOverride('meeting.minutes', 'CUSTOM_MEETING_PROMPT_HEADER')
  const chatId = trans.data.meeting.chatSessionId
  const injected = contexts['siling:meeting'].text({ agent: { session: { id: chatId, cwd: root } } })
  assert.match(injected, /^CUSTOM_MEETING_PROMPT_HEADER/)
  assert.match(injected, /决定先跑 341 任务/)

  const readOut = JSON.parse(
    await tools.siling_meeting.execute(
      { action: 'read_transcript', offset: 0, limit: 10 },
      { agent: { session: { id: chatId, cwd: root } } },
    ),
  )
  assert.equal(readOut.total, 2)
  assert.equal(readOut.lines[0].speaker, '我')
  assert.equal(readOut.lines[1].speaker, '沈怀明')

  const propOut = JSON.parse(
    await tools.siling_meeting.execute(
      {
        action: 'propose',
        mode: 'create',
        target: 'journal',
        group: '专题笔记',
        title: '2026-12-06 RSI 路线同步会',
        body: '## 核心结论\n\n**会中判断。** 本周优先打通 341 任务仿真接口，41 题留作确认。（00:00–00:02）\n',
        reason: '基于逐字稿与会中标记整理',
      },
      { agent: { session: { id: chatId, cwd: root } } },
    ),
  )
  assert.equal(propOut.status, '待界面审阅')

  // 6. Save proposal -> creates meeting minutes with type: meeting frontmatter + attachments/逐字稿.md
  const saved = await callMeeting('saveProposal', { meetingId: mid, proposalId: propOut.proposalId })
  assert.equal(saved.status, 200)
  assert.equal(saved.data.receipt.target, 'journal')
  assert.ok(saved.data.receipt.transcriptPath)
  const transcriptDisk = await readFile(saved.data.receipt.transcriptPath, 'utf8')
  assert.match(transcriptDisk, /本周优先打通 341 任务仿真接口/)
  assert.match(transcriptDisk, /沈怀明/)
  assert.match(transcriptDisk, /决定先跑 341 任务/)

  const minutesDisk = await readFile(join(root, '具身学习日志', saved.data.receipt.id), 'utf8')
  assert.match(minutesDisk, /type: meeting/)
  assert.match(minutesDisk, /\[逐字稿\]\(\.\.\/attachments\//)
  assert.match(minutesDisk, /外置盘 PSSD/)

  // Verify formatTranscriptMarkdown standalone output
  const mdPreview = formatTranscriptMarkdown(saved.data.meeting, trans.data.meeting.transcript)
  assert.match(mdPreview, /## 会中时间标记/)

  // 7. External audio upload route (/api/siling.meeting-upload)
  const uploadWav = makeSyntheticWav(1.5, [[0.1, 1.3, 0.3, 440]])
  const uploadRes = await routes['/api/siling.meeting-upload'].fetch(
    new Request('http://127.0.0.1/api/siling.meeting-upload?session=ok&filename=external-talk.wav', {
      method: 'POST',
      body: uploadWav,
    }),
  )
  assert.equal(uploadRes.status, 200)
  const uploadJson = await uploadRes.json()
  assert.equal(uploadJson.meeting.title, 'external-talk')
  assert.equal(uploadJson.meeting.audioStatus.location, 'external')
  assert.ok(uploadJson.meeting.durationMs >= 1000)
})
