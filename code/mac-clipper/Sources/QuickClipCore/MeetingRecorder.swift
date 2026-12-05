import AVFoundation
import AudioToolbox
import CoreAudio
import Foundation

public enum RecordingState: String, Codable, Sendable {
    case idle
    case recording
    case paused
}

public enum RecordingMode: String, Codable, Sendable, CaseIterable {
    case dual
    case mic
    case system

    public var label: String {
        switch self {
        case .dual: return "双轨"
        case .mic: return "仅麦"
        case .system: return "仅系统"
        }
    }

    public var next: RecordingMode {
        switch self {
        case .dual: return .mic
        case .mic: return .system
        case .system: return .dual
        }
    }
}

public struct RecordingSnapshot: Codable, Equatable, Sendable {
    public let state: RecordingState
    public let meetingId: String
    public let mode: RecordingMode
    public let elapsedMs: Int
    public let micLevel: Double
    public let systemLevel: Double
    public let systemSilentWarning: Bool
    public let micPath: String
    public let systemPath: String
}

public struct RecordingStopResult: Codable, Equatable, Sendable {
    public let meetingId: String
    public let mode: RecordingMode
    public let durationMs: Int
    public let micPath: String
    public let systemPath: String
}

public enum MeetingRecorderError: LocalizedError {
    case alreadyRecording
    case notRecording
    case microphoneDenied
    case systemAudioUnavailable(String)
    case ioFailure(String)

    public var errorDescription: String? {
        switch self {
        case .alreadyRecording:
            return "当前已有会议正在录音"
        case .notRecording:
            return "当前没有进行中的录音"
        case .microphoneDenied:
            return "未获得麦克风权限，请在「系统设置 → 隐私与安全性 → 麦克风」中允许 LibraryQuickClip"
        case .systemAudioUnavailable(let detail):
            return "无法开启系统音频采集：\(detail)"
        case .ioFailure(let detail):
            return "音频文件读写失败：\(detail)"
        }
    }
}

/// Lightweight streaming PCM16 Mono 16kHz WAV file writer.
public final class PCM16WavWriter {
    public let url: URL
    public let sampleRate: UInt32
    private var handle: FileHandle?
    private var dataBytesWritten: UInt32 = 0

    public init(url: URL, sampleRate: UInt32 = 16000) throws {
        self.url = url
        self.sampleRate = sampleRate
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: url.path, contents: nil)
        let fh = try FileHandle(forWritingTo: url)
        self.handle = fh
        try writeHeader(to: fh, dataSize: 0)
    }

    public func append(floatSamples: [Float], inputSampleRate: Double, inputChannels: Int) {
        guard let fh = handle, !floatSamples.isEmpty, inputSampleRate > 0, inputChannels > 0 else { return }
        let frameCount = floatSamples.count / inputChannels
        guard frameCount > 0 else { return }

        let targetRate = Double(sampleRate)
        let outFrames = max(1, Int((Double(frameCount) * targetRate / inputSampleRate).rounded()))
        var pcm = [Int16](repeating: 0, count: outFrames)
        let ratio = Double(frameCount) / Double(outFrames)

        for i in 0..<outFrames {
            let srcPos = Double(i) * ratio
            let idx0 = min(frameCount - 1, Int(srcPos))
            let idx1 = min(frameCount - 1, idx0 + 1)
            let frac = Float(srcPos - Double(idx0))

            var s0: Float = 0
            var s1: Float = 0
            for ch in 0..<inputChannels {
                s0 += floatSamples[idx0 * inputChannels + ch]
                s1 += floatSamples[idx1 * inputChannels + ch]
            }
            let mono = (s0 * (1.0 - frac) + s1 * frac) / Float(inputChannels)
            let clamped = max(-1.0, min(1.0, mono))
            pcm[i] = Int16(clamped * 32767.0).littleEndian
        }

        pcm.withUnsafeBytes { raw in
            if let base = raw.baseAddress, raw.count > 0 {
                let data = Data(bytes: base, count: raw.count)
                try? fh.write(contentsOf: data)
                dataBytesWritten = dataBytesWritten &+ UInt32(raw.count)
            }
        }
    }

    public func close() {
        guard let fh = handle else { return }
        handle = nil
        do {
            try fh.seek(toOffset: 0)
            try writeHeader(to: fh, dataSize: dataBytesWritten)
            try fh.synchronize()
            try fh.close()
        } catch {
            try? fh.close()
        }
    }

    private func writeHeader(to fh: FileHandle, dataSize: UInt32) throws {
        var header = Data(capacity: 44)
        let channels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let byteRate: UInt32 = sampleRate * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign: UInt16 = channels * (bitsPerSample / 8)
        let riffSize: UInt32 = 36 &+ dataSize

        func appendU32(_ v: UInt32) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { header.append(contentsOf: $0) }
        }
        func appendU16(_ v: UInt16) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { header.append(contentsOf: $0) }
        }

        header.append(contentsOf: "RIFF".utf8)
        appendU32(riffSize)
        header.append(contentsOf: "WAVE".utf8)
        header.append(contentsOf: "fmt ".utf8)
        appendU32(16) // PCM fmt chunk
        appendU16(1) // PCM format
        appendU16(channels)
        appendU32(sampleRate)
        appendU32(byteRate)
        appendU16(blockAlign)
        appendU16(bitsPerSample)
        header.append(contentsOf: "data".utf8)
        appendU32(dataSize)

        try fh.write(contentsOf: header)
    }
}

/// Captures system audio on macOS 14.2+ using Core Audio Process Tap without virtual audio drivers.
@available(macOS 14.2, *)
private final class SystemAudioTapCapture {
    private var tapID: AudioObjectID = kAudioObjectUnknown
    private var aggregateID: AudioObjectID = kAudioObjectUnknown
    private var ioProcID: AudioDeviceIOProcID?
    private let writerQueue: DispatchQueue
    private let onSamples: ([Float], Double, Int) -> Void

    init(writerQueue: DispatchQueue, onSamples: @escaping ([Float], Double, Int) -> Void) {
        self.writerQueue = writerQueue
        self.onSamples = onSamples
    }

    func start() throws {
        let tapDesc = CATapDescription(monoGlobalTapButExcludeProcesses: [])
        tapDesc.uuid = UUID()
        tapDesc.isPrivate = true
        tapDesc.muteBehavior = .unmuted

        var createdTapID: AudioObjectID = kAudioObjectUnknown
        let tapStatus = AudioHardwareCreateProcessTap(tapDesc, &createdTapID)
        guard tapStatus == noErr, createdTapID != kAudioObjectUnknown else {
            throw MeetingRecorderError.systemAudioUnavailable("AudioHardwareCreateProcessTap 失败 (OSStatus \(tapStatus))")
        }
        self.tapID = createdTapID

        // Query tap stream format
        var streamDesc = AudioStreamBasicDescription()
        var propSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        var formatAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let fmtStatus = AudioObjectGetPropertyData(createdTapID, &formatAddr, 0, nil, &propSize, &streamDesc)
        let tapSampleRate = (fmtStatus == noErr && streamDesc.mSampleRate > 0) ? streamDesc.mSampleRate : 48000.0
        let tapChannels = (fmtStatus == noErr && streamDesc.mChannelsPerFrame > 0) ? Int(streamDesc.mChannelsPerFrame) : 1
        let isNonInterleaved = (streamDesc.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0

        let tapUID = tapDesc.uuid.uuidString
        let aggUID = "com.library.quickclip.tap.\(UUID().uuidString)"
        let aggDict: [String: Any] = [
            kAudioAggregateDeviceNameKey: "LibraryMeetingTap",
            kAudioAggregateDeviceUIDKey: aggUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceTapListKey: [
                [
                    kAudioSubTapUIDKey: tapUID,
                    kAudioSubTapDriftCompensationKey: true,
                ]
            ],
        ]

        var createdAggID: AudioObjectID = kAudioObjectUnknown
        let aggStatus = AudioHardwareCreateAggregateDevice(aggDict as CFDictionary, &createdAggID)
        guard aggStatus == noErr, createdAggID != kAudioObjectUnknown else {
            stop()
            throw MeetingRecorderError.systemAudioUnavailable("创建系统音频聚合设备失败 (OSStatus \(aggStatus))")
        }
        self.aggregateID = createdAggID

        var createdProcID: AudioDeviceIOProcID?
        let procStatus = AudioDeviceCreateIOProcIDWithBlock(&createdProcID, createdAggID, nil) { [weak self] _, inInputData, _, _, _ in
            guard let self else { return }
            let bufferList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
            guard !bufferList.isEmpty else { return }

            var samples: [Float] = []
            if isNonInterleaved || bufferList.count > 1 {
                let firstBuf = bufferList[0]
                guard firstBuf.mData != nil, firstBuf.mDataByteSize > 0 else { return }
                let frames = Int(firstBuf.mDataByteSize) / MemoryLayout<Float>.size
                let chCount = bufferList.count
                samples = [Float](repeating: 0, count: frames)
                for bIdx in 0..<chCount {
                    if let ptr = bufferList[bIdx].mData?.assumingMemoryBound(to: Float.self) {
                        let n = min(frames, Int(bufferList[bIdx].mDataByteSize) / MemoryLayout<Float>.size)
                        for f in 0..<n {
                            samples[f] += ptr[f] / Float(chCount)
                        }
                    }
                }
                let captured = samples
                self.writerQueue.async {
                    self.onSamples(captured, tapSampleRate, 1)
                }
            } else {
                let buf = bufferList[0]
                guard let ptr = buf.mData?.assumingMemoryBound(to: Float.self), buf.mDataByteSize > 0 else { return }
                let count = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
                let captured = Array(UnsafeBufferPointer(start: ptr, count: count))
                let ch = max(1, Int(buf.mNumberChannels) > 0 ? Int(buf.mNumberChannels) : tapChannels)
                self.writerQueue.async {
                    self.onSamples(captured, tapSampleRate, ch)
                }
            }
        }

        guard procStatus == noErr, let procID = createdProcID else {
            stop()
            throw MeetingRecorderError.systemAudioUnavailable("注册系统音频回调失败 (OSStatus \(procStatus))")
        }
        self.ioProcID = procID

        let startStatus = AudioDeviceStart(createdAggID, procID)
        guard startStatus == noErr else {
            stop()
            throw MeetingRecorderError.systemAudioUnavailable("启动系统音频采集失败 (OSStatus \(startStatus))")
        }
    }

    func stop() {
        if let procID = ioProcID, aggregateID != kAudioObjectUnknown {
            AudioDeviceStop(aggregateID, procID)
            AudioDeviceDestroyIOProcID(aggregateID, procID)
            ioProcID = nil
        }
        if aggregateID != kAudioObjectUnknown {
            AudioHardwareDestroyAggregateDevice(aggregateID)
            aggregateID = kAudioObjectUnknown
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = kAudioObjectUnknown
        }
    }

    deinit {
        stop()
    }
}

/// Dual-track native meeting audio recorder (Local Microphone + macOS Core Audio System Tap).
public final class MeetingRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private let writerQueue = DispatchQueue(label: "com.library.quickclip.recorder.writer", qos: .utility)

    private var state: RecordingState = .idle
    private var meetingId: String = ""
    private var mode: RecordingMode = .dual
    private var startedAt: Date?
    private var pausedAt: Date?
    private var accumulatedPausedSec: TimeInterval = 0

    private var micLevel: Double = 0
    private var systemLevel: Double = 0
    private var systemHasNonZeroSample: Bool = false

    private var micPath: String = ""
    private var systemPath: String = ""
    private var micWriter: PCM16WavWriter?
    private var systemWriter: PCM16WavWriter?
    private var audioEngine: AVAudioEngine?
    private var systemCaptureObj: AnyObject?

    public var onStateChanged: ((RecordingSnapshot) -> Void)?

    public init() {}

    public func snapshot() -> RecordingSnapshot {
        lock.lock()
        defer { lock.unlock() }
        return buildSnapshotLocked()
    }

    private func buildSnapshotLocked() -> RecordingSnapshot {
        let elapsedMs = computeElapsedMsLocked()
        let warnSilent = (state == .recording && mode != .mic && elapsedMs >= 6000 && !systemHasNonZeroSample)
        return RecordingSnapshot(
            state: state,
            meetingId: meetingId,
            mode: mode,
            elapsedMs: elapsedMs,
            micLevel: state == .recording ? micLevel : 0,
            systemLevel: state == .recording ? systemLevel : 0,
            systemSilentWarning: warnSilent,
            micPath: micPath,
            systemPath: systemPath
        )
    }

    private func computeElapsedMsLocked() -> Int {
        guard let start = startedAt else { return 0 }
        let ref = (state == .paused ? pausedAt : nil) ?? Date()
        let activeSec = max(0, ref.timeIntervalSince(start) - accumulatedPausedSec)
        return Int((activeSec * 1000.0).rounded())
    }

    public func start(meetingId: String, mode: RecordingMode, outputDir: URL) throws -> RecordingSnapshot {
        lock.lock()
        if state != .idle {
            lock.unlock()
            throw MeetingRecorderError.alreadyRecording
        }
        lock.unlock()

        try FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)

        // Check microphone permission when mic capture is requested
        if mode == .dual || mode == .mic {
            let auth = AVCaptureDevice.authorizationStatus(for: .audio)
            if auth == .denied || auth == .restricted {
                throw MeetingRecorderError.microphoneDenied
            }
            if auth == .notDetermined {
                let sem = DispatchSemaphore(value: 0)
                var granted = false
                AVCaptureDevice.requestAccess(for: .audio) { ok in
                    granted = ok
                    sem.signal()
                }
                _ = sem.wait(timeout: .now() + 30)
                if !granted {
                    throw MeetingRecorderError.microphoneDenied
                }
            }
        }

        let micURL = outputDir.appendingPathComponent("mic.wav")
        let sysURL = outputDir.appendingPathComponent("system.wav")
        var newMicWriter: PCM16WavWriter?
        var newSysWriter: PCM16WavWriter?
        var newEngine: AVAudioEngine?
        var newSystemCapture: AnyObject?

        do {
            if mode == .dual || mode == .mic {
                let writer = try PCM16WavWriter(url: micURL, sampleRate: 16000)
                newMicWriter = writer
                let engine = AVAudioEngine()
                let input = engine.inputNode
                let hwFormat = input.outputFormat(forBus: 0)
                guard hwFormat.sampleRate > 0 && hwFormat.channelCount > 0 else {
                    throw MeetingRecorderError.ioFailure("未检测到可用的麦克风输入设备")
                }
                let channels = Int(hwFormat.channelCount)
                let sampleRate = hwFormat.sampleRate
                input.installTap(onBus: 0, bufferSize: 2048, format: hwFormat) { [weak self] buffer, _ in
                    guard let self else { return }
                    let frames = Int(buffer.frameLength)
                    guard frames > 0, let channelData = buffer.floatChannelData else { return }
                    var mono = [Float](repeating: 0, count: frames)
                    var sumSq: Double = 0
                    for f in 0..<frames {
                        var v: Float = 0
                        for ch in 0..<channels {
                            v += channelData[ch][f]
                        }
                        v /= Float(channels)
                        mono[f] = v
                        sumSq += Double(v) * Double(v)
                    }
                    let rms = sqrt(sumSq / Double(frames))
                    self.lock.lock()
                    let active = self.state == .recording
                    self.micLevel = active ? rms : 0
                    self.lock.unlock()
                    guard active else { return }
                    self.writerQueue.async {
                        writer.append(floatSamples: mono, inputSampleRate: sampleRate, inputChannels: 1)
                    }
                }
                engine.prepare()
                try engine.start()
                newEngine = engine
            }

            if mode == .dual || mode == .system {
                if #available(macOS 14.2, *) {
                    let writer = try PCM16WavWriter(url: sysURL, sampleRate: 16000)
                    newSysWriter = writer
                    let tapCapture = SystemAudioTapCapture(writerQueue: writerQueue) { [weak self] samples, sr, ch in
                        guard let self, !samples.isEmpty else { return }
                        var sumSq: Double = 0
                        var peak: Float = 0
                        for s in samples {
                            let a = abs(s)
                            if a > peak { peak = a }
                            sumSq += Double(s) * Double(s)
                        }
                        let rms = sqrt(sumSq / Double(samples.count))
                        self.lock.lock()
                        let active = self.state == .recording
                        self.systemLevel = active ? rms : 0
                        if peak > 0.0002 {
                            self.systemHasNonZeroSample = true
                        }
                        self.lock.unlock()
                        guard active else { return }
                        writer.append(floatSamples: samples, inputSampleRate: sr, inputChannels: ch)
                    }
                    try tapCapture.start()
                    newSystemCapture = tapCapture
                } else {
                    throw MeetingRecorderError.systemAudioUnavailable("需要 macOS 14.2 及以上系统才能免虚拟声卡抓取系统音频")
                }
            }
        } catch {
            newEngine?.inputNode.removeTap(onBus: 0)
            newEngine?.stop()
            if #available(macOS 14.2, *), let cap = newSystemCapture as? SystemAudioTapCapture {
                cap.stop()
            }
            newMicWriter?.close()
            newSysWriter?.close()
            throw error
        }

        lock.lock()
        self.state = .recording
        self.meetingId = meetingId
        self.mode = mode
        self.startedAt = Date()
        self.pausedAt = nil
        self.accumulatedPausedSec = 0
        self.micLevel = 0
        self.systemLevel = 0
        self.systemHasNonZeroSample = false
        self.micPath = (mode == .dual || mode == .mic) ? micURL.path : ""
        self.systemPath = (mode == .dual || mode == .system) ? sysURL.path : ""
        self.micWriter = newMicWriter
        self.systemWriter = newSysWriter
        self.audioEngine = newEngine
        self.systemCaptureObj = newSystemCapture
        let snap = buildSnapshotLocked()
        lock.unlock()

        onStateChanged?(snap)
        return snap
    }

    public func pause() throws -> RecordingSnapshot {
        lock.lock()
        guard state == .recording else {
            lock.unlock()
            throw MeetingRecorderError.notRecording
        }
        state = .paused
        pausedAt = Date()
        micLevel = 0
        systemLevel = 0
        let snap = buildSnapshotLocked()
        lock.unlock()
        onStateChanged?(snap)
        return snap
    }

    public func resume() throws -> RecordingSnapshot {
        lock.lock()
        guard state == .paused else {
            lock.unlock()
            throw MeetingRecorderError.notRecording
        }
        if let p = pausedAt {
            accumulatedPausedSec += max(0, Date().timeIntervalSince(p))
        }
        pausedAt = nil
        state = .recording
        let snap = buildSnapshotLocked()
        lock.unlock()
        onStateChanged?(snap)
        return snap
    }

    public func stop() throws -> RecordingStopResult {
        lock.lock()
        guard state == .recording || state == .paused else {
            lock.unlock()
            throw MeetingRecorderError.notRecording
        }
        let finishedId = meetingId
        let finishedMode = mode
        let durationMs = computeElapsedMsLocked()
        let outMicPath = micPath
        let outSysPath = systemPath
        let engine = audioEngine
        let sysCap = systemCaptureObj
        let mWriter = micWriter
        let sWriter = systemWriter

        state = .idle
        meetingId = ""
        startedAt = nil
        pausedAt = nil
        accumulatedPausedSec = 0
        micLevel = 0
        systemLevel = 0
        systemHasNonZeroSample = false
        micPath = ""
        systemPath = ""
        audioEngine = nil
        systemCaptureObj = nil
        micWriter = nil
        systemWriter = nil
        let idleSnap = buildSnapshotLocked()
        lock.unlock()

        engine?.inputNode.removeTap(onBus: 0)
        engine?.stop()
        if #available(macOS 14.2, *), let cap = sysCap as? SystemAudioTapCapture {
            cap.stop()
        }

        // Flush pending audio buffers on writerQueue synchronously before finalizing WAV headers
        writerQueue.sync {
            mWriter?.close()
            sWriter?.close()
        }

        onStateChanged?(idleSnap)
        return RecordingStopResult(
            meetingId: finishedId,
            mode: finishedMode,
            durationMs: durationMs,
            micPath: outMicPath,
            systemPath: outSysPath
        )
    }
}
