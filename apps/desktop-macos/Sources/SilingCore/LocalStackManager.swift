import Darwin
import Foundation

public struct BackendServiceStatus: Equatable, Sendable {
    public let apiRunning: Bool
    public let dshRunning: Bool
    public let apiPort: Int
    public let dshPort: Int
    public let pythonExecutable: String
    public let logPath: String

    public init(
        apiRunning: Bool,
        dshRunning: Bool,
        apiPort: Int = 8787,
        dshPort: Int = 3081,
        pythonExecutable: String = "",
        logPath: String = ""
    ) {
        self.apiRunning = apiRunning
        self.dshRunning = dshRunning
        self.apiPort = apiPort
        self.dshPort = dshPort
        self.pythonExecutable = pythonExecutable
        self.logPath = logPath
    }
}

/// Self-contained macOS backend environment hydrator and process lifecycle controller.
///
/// Enables the standalone macOS App (`Siling.app`) to launch cleanly from Finder, Spotlight,
/// Dock, or Login Items without needing a terminal or external launcher script:
/// - Hydrates the user's login shell `PATH` (Conda/Miniconda, Homebrew, Node, Codex, Antigravity).
/// - Resolves a working `python3` executable (embedded Info.plist hint -> Conda -> Homebrew -> PATH).
/// - Starts, probes, restarts, and gracefully stops `Library API (8787)` and `DSH Host (3081/3082)`.
public enum LocalStackManager {
    public static let defaultApiPort = 8787

    public static var launcherLogURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/Siling/backend-launcher.log")
    }

    private static let envLock = NSLock()
    private static var cachedLoginEnv: [String: String]?

    /// Captures login shell environment safely (cached per process, bounded 3s timeout) so Finder/Login launches
    /// inherit Homebrew, Conda, Node, Codex, and Antigravity CLI paths.
    public static func hydrateLoginEnvironment(forceRefresh: Bool = false) -> [String: String] {
        envLock.lock()
        if !forceRefresh, let cached = cachedLoginEnv {
            envLock.unlock()
            return cached
        }
        envLock.unlock()

        var env = ProcessInfo.processInfo.environment
        let fm = FileManager.default
        let shell = env["SHELL"].flatMap { fm.isExecutableFile(atPath: $0) ? $0 : nil } ?? "/bin/zsh"

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: shell)
        proc.arguments = ["-l", "-c", "/usr/bin/env -0"]
        proc.standardInput = FileHandle.nullDevice
        let outPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = FileHandle.nullDevice

        let done = DispatchSemaphore(value: 0)
        let readGroup = DispatchGroup()
        var captured = Data()
        proc.terminationHandler = { _ in done.signal() }

        do {
            try proc.run()
            readGroup.enter()
            DispatchQueue.global(qos: .utility).async {
                captured = outPipe.fileHandleForReading.readDataToEndOfFile()
                readGroup.leave()
            }
            if done.wait(timeout: .now() + 3.0) == .timedOut {
                proc.terminate()
                _ = readGroup.wait(timeout: .now() + 0.4)
            } else {
                _ = readGroup.wait(timeout: .now() + 0.8)
                for entry in captured.split(separator: 0) {
                    guard let line = String(data: Data(entry), encoding: .utf8),
                          let eqIdx = line.firstIndex(of: "=") else { continue }
                    let key = String(line[..<eqIdx])
                    let val = String(line[line.index(after: eqIdx)...])
                    if !key.isEmpty {
                        env[key] = val
                    }
                }
            }
        } catch {
            // Fall back to inherited environment
        }

        envLock.lock()
        cachedLoginEnv = env
        envLock.unlock()
        return env
    }

    public static func resolvePythonExecutable(
        env: [String: String] = ProcessInfo.processInfo.environment,
        bundleInfo: [String: Any]? = Bundle.main.infoDictionary,
        homeDir: String = FileManager.default.homeDirectoryForCurrentUser.path
    ) -> String {
        let fm = FileManager.default
        var candidates: [String] = []
        if let envPy = env["SILING_PYTHON"], !envPy.isEmpty {
            candidates.append(envPy)
        }
        if let plistPy = bundleInfo?["SilingPythonExecutable"] as? String, !plistPy.isEmpty {
            candidates.append(plistPy)
        }
        candidates.append(contentsOf: [
            "\(homeDir)/miniconda3/bin/python3",
            "\(homeDir)/anaconda3/bin/python3",
            "\(homeDir)/miniforge3/bin/python3",
            "\(homeDir)/mambaforge/bin/python3",
            "/opt/homebrew/bin/python3",
            "/usr/local/bin/python3",
        ])
        if let pathVal = env["PATH"] {
            for dir in pathVal.split(separator: ":") {
                let candidate = (String(dir) as NSString).appendingPathComponent("python3")
                if candidate != "/usr/bin/python3" {
                    candidates.append(candidate)
                }
            }
        }
        candidates.append("/usr/bin/python3")

        for candidate in candidates {
            if fm.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return "/usr/bin/python3"
    }

    public static func buildSubprocessEnvironment(
        base: [String: String],
        pythonExecutable: String,
        homeDir: String = FileManager.default.homeDirectoryForCurrentUser.path
    ) -> [String: String] {
        var env = base
        let fm = FileManager.default
        let pyDir = (pythonExecutable as NSString).deletingLastPathComponent
        let priorityDirs = [
            pyDir,
            "\(homeDir)/.cache/dsh-build-tools/node24/node_modules/node-bin-darwin-arm64/bin",
            "\(homeDir)/.cache/dsh-build-tools/node_modules/.bin",
            "\(homeDir)/.local/bin",
            "\(homeDir)/.gemini/antigravity/bin",
            "\(homeDir)/Library/Application Support/Antigravity/bin",
            "/opt/homebrew/bin",
            "/opt/homebrew/sbin",
            "/usr/local/bin",
        ]
        let existingDirs = (env["PATH"] ?? "").split(separator: ":").map(String.init)
        let fallbackDirs = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]

        var merged: [String] = []
        var seen = Set<String>()
        for dir in priorityDirs + existingDirs + fallbackDirs {
            let trimmed = dir.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !seen.contains(trimmed) else { continue }
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: trimmed, isDirectory: &isDir), isDir.boolValue {
                merged.append(trimmed)
                seen.insert(trimmed)
            }
        }
        env["PATH"] = merged.joined(separator: ":")
        if (env["LANG"] ?? "").isEmpty {
            env["LANG"] = "en_US.UTF-8"
        }
        env["PYTHONUNBUFFERED"] = "1"
        return env
    }

    public static func isTcpPortOpen(_ port: Int) -> Bool {
        guard port > 0 && port <= 65535 else { return false }
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }

        var tv = timeval(tv_sec: 0, tv_usec: 250_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(port).bigEndian
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let res = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return res == 0
    }

    public static func probeStatus(config: ClipperConfig, apiPort: Int = defaultApiPort) -> BackendServiceStatus {
        let env = hydrateLoginEnvironment()
        let py = resolvePythonExecutable(env: env)
        return BackendServiceStatus(
            apiRunning: isTcpPortOpen(apiPort),
            dshRunning: isTcpPortOpen(config.port),
            apiPort: apiPort,
            dshPort: config.port,
            pythonExecutable: py,
            logPath: launcherLogURL.path
        )
    }

    /// Runs `apps/workspace/launch.py --no-open --no-clipper` with hydrated login environment
    /// and resolved Python, streaming user-friendly startup status messages to `onProgress`.
    @discardableResult
    public static func runBackendLauncher(
        config: ClipperConfig,
        restartDsh: Bool = false,
        onProgress: ((String) -> Void)? = nil
    ) -> (exitCode: Int32, output: String) {
        let script = config.launchScriptURL
        guard FileManager.default.fileExists(atPath: script.path) else {
            return (-1, "找不到启动脚本：\(script.path)")
        }

        let loginEnv = hydrateLoginEnvironment()
        let py = resolvePythonExecutable(env: loginEnv)
        var subEnv = buildSubprocessEnvironment(base: loginEnv, pythonExecutable: py)
        subEnv["SILING_HOME"] = config.libraryRoot
        subEnv["SILING_CODE_ROOT"] = config.workspaceCheckout

        var args = [
            script.path,
            "--library", config.libraryRoot,
            "--port", String(config.port),
            "--no-open",
            "--no-clipper",
        ]
        if restartDsh {
            args.append("--restart")
        }

        onProgress?("正在启动 Library API (8787) 与工作台后端 (:\(config.port))…")

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: py)
        proc.arguments = args
        proc.currentDirectoryURL = script.deletingLastPathComponent()
        proc.environment = subEnv
        proc.standardInput = FileHandle.nullDevice

        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = pipe

        let lock = NSLock()
        var collected = ""
        var lineBuffer = ""

        pipe.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty { return }
            guard let chunk = String(data: data, encoding: .utf8) else { return }
            lock.lock()
            collected.append(chunk)
            lineBuffer.append(chunk)
            let parts = lineBuffer.components(separatedBy: "\n")
            lineBuffer = parts.last ?? ""
            let complete = Array(parts.dropLast())
            lock.unlock()

            for line in complete {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.contains("node build.mjs") || trimmed.contains("> build") {
                    onProgress?("正在构建工作台前端资源…")
                } else if trimmed.contains("build-runtime-cache") {
                    onProgress?("正在校验轻量运行时缓存…")
                } else if trimmed.contains("Library Workspace is ready") {
                    onProgress?("后台服务已就绪，正在建立连接…")
                }
            }
        }

        let logURL = launcherLogURL
        let fm = FileManager.default
        try? fm.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let attrs = try? fm.attributesOfItem(atPath: logURL.path),
           let size = attrs[.size] as? NSNumber,
           size.int64Value > 0 {
            let prevURL = logURL.deletingLastPathComponent().appendingPathComponent("backend-launcher.log.prev")
            try? fm.removeItem(at: prevURL)
            try? fm.moveItem(at: logURL, to: prevURL)
        }
        let header = "=== Siling Backend Launcher (\(ISO8601DateFormatter().string(from: Date()))) ===\n"
            + "python: \(py)\n"
            + "args: \(args.joined(separator: " "))\n\n"

        do {
            try proc.run()
            proc.waitUntilExit()
            pipe.fileHandleForReading.readabilityHandler = nil
            let tailData = pipe.fileHandleForReading.readDataToEndOfFile()
            if let tail = String(data: tailData, encoding: .utf8), !tail.isEmpty {
                lock.lock()
                collected.append(tail)
                lock.unlock()
            }
            let fullLog = header + collected + "\n[exit \(proc.terminationStatus)]\n"
            try? fullLog.write(to: logURL, atomically: true, encoding: .utf8)
            return (proc.terminationStatus, collected)
        } catch {
            pipe.fileHandleForReading.readabilityHandler = nil
            let errText = "无法执行启动命令：\(error.localizedDescription)"
            try? (header + errText + "\n").write(to: logURL, atomically: true, encoding: .utf8)
            return (-1, errText)
        }
    }

    private static func runCapture(_ executable: String, _ args: [String]) -> String {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: executable)
        proc.arguments = args
        proc.standardInput = FileHandle.nullDevice
        let outPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            let data = outPipe.fileHandleForReading.readDataToEndOfFile()
            proc.waitUntilExit()
            return String(data: data, encoding: .utf8) ?? ""
        } catch {
            return ""
        }
    }

    private static func commandForPid(_ pid: Int32) -> String {
        runCapture("/bin/ps", ["-p", "\(pid)", "-o", "command="]).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func listeningPids(onPort port: Int) -> [Int32] {
        let out = runCapture("/usr/sbin/lsof", ["-nP", "-tiTCP:\(port)", "-sTCP:LISTEN"])
        return out
            .split(whereSeparator: { $0.isNewline })
            .compactMap { Int32($0.trimmingCharacters(in: .whitespaces)) }
    }

    private static func terminatePid(_ pid: Int32, killGroup: Bool, waitSeconds: TimeInterval = 3.5) {
        guard DshClient.isProcessAlive(pid) else { return }
        if killGroup {
            _ = killpg(pid, SIGTERM)
        }
        _ = kill(pid, SIGTERM)
        let deadline = Date().addingTimeInterval(waitSeconds)
        while Date() < deadline && DshClient.isProcessAlive(pid) {
            Thread.sleep(forTimeInterval: 0.1)
        }
    }

    /// Gracefully stops the local DSH Host on `config.port` and (optionally) the Library API on `apiPort`.
    /// Only terminates processes whose command matches DSH or `backend.cli` to avoid touching unrelated apps.
    public static func stopBackendServices(
        config: ClipperConfig,
        stopApi: Bool = true,
        apiPort: Int = defaultApiPort
    ) {
        // 1. Stop DSH web host
        var dshPids = Set<Int32>()
        if let pidFromFile = config.discoverDshPid() {
            let cmd = commandForPid(pidFromFile)
            if cmd.contains("deepseek-harness") || cmd.contains("dsh") || cmd.contains("bin.js") {
                dshPids.insert(pidFromFile)
            }
        }
        for pid in listeningPids(onPort: config.port) {
            let cmd = commandForPid(pid)
            if cmd.contains("deepseek-harness") || cmd.contains("dsh") || cmd.contains("bin.js") {
                dshPids.insert(pid)
            }
        }
        for pid in dshPids {
            terminatePid(pid, killGroup: true, waitSeconds: 4.0)
        }

        // 2. Stop Library API (8787)
        if stopApi {
            for pid in listeningPids(onPort: apiPort) {
                let cmd = commandForPid(pid)
                if cmd.contains("backend.cli") {
                    terminatePid(pid, killGroup: true, waitSeconds: 3.5)
                }
            }
        }
    }
}
