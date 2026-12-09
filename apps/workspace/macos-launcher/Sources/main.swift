import AppKit
import Foundation

// MARK: - Configuration & Environment Resolution

struct LauncherConfig {
    let workspaceRoot: String
    let launchScriptPath: String
    let pythonExecutable: String
    let workspacePort: Int
    let apiPort: Int
    let runtimeDir: String
    let launcherLogPath: String

    static func resolve(env: [String: String]) -> LauncherConfig {
        let info = Bundle.main.infoDictionary ?? [:]
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path

        var root = (env["LIBRARY_WORKSPACE_ROOT"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if root.isEmpty {
            root = (info["LibraryWorkspaceRoot"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if root.isEmpty || !fm.fileExists(atPath: (root as NSString).appendingPathComponent("code/dsh-workspace/launch.py")) {
            let clipCfgPath = (home as NSString).appendingPathComponent(".library-quick-clip.json")
            if let data = fm.contents(atPath: clipCfgPath),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                for key in ["workspaceCheckout", "libraryRoot"] {
                    if let candidate = obj[key] as? String, !candidate.isEmpty,
                       fm.fileExists(atPath: (candidate as NSString).appendingPathComponent("code/dsh-workspace/launch.py")) {
                        root = candidate
                        break
                    }
                }
            }
        }

        let workspacePort = Int(env["LIBRARY_WORKSPACE_PORT"] ?? "")
            ?? (info["LibraryWorkspacePort"] as? Int)
            ?? 3081
        let apiPort = Int(env["LIBRARY_API_PORT"] ?? "")
            ?? (info["LibraryApiPort"] as? Int)
            ?? 8787

        let pythonExecutable = resolvePythonExecutable(env: env, info: info, home: home)
        let launchScript = (root as NSString).appendingPathComponent("code/dsh-workspace/launch.py")
        let runtimeDir = (root as NSString).appendingPathComponent("data/runtime/dsh-library")
        let launcherLog = (runtimeDir as NSString).appendingPathComponent("launcher-app.log")

        return LauncherConfig(
            workspaceRoot: root,
            launchScriptPath: launchScript,
            pythonExecutable: pythonExecutable,
            workspacePort: workspacePort,
            apiPort: apiPort,
            runtimeDir: runtimeDir,
            launcherLogPath: launcherLog
        )
    }

    private static func resolvePythonExecutable(env: [String: String], info: [String: Any], home: String) -> String {
        let fm = FileManager.default
        var candidates: [String] = []
        if let envPy = env["LIBRARY_PYTHON"], !envPy.isEmpty {
            candidates.append(envPy)
        }
        if let plistPy = info["LibraryPythonExecutable"] as? String, !plistPy.isEmpty {
            candidates.append(plistPy)
        }
        candidates.append(contentsOf: [
            "\(home)/miniconda3/bin/python3",
            "\(home)/anaconda3/bin/python3",
            "\(home)/miniforge3/bin/python3",
            "\(home)/mambaforge/bin/python3",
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
}

enum EnvironmentHelper {
    /// Captures login shell environment safely with a short timeout so Finder/Spotlight launches
    /// inherit Homebrew, Conda, Node, Codex, and Antigravity CLI paths.
    static func hydrateLoginEnvironment() -> [String: String] {
        var env = ProcessInfo.processInfo.environment
        let shell = env["SHELL"].flatMap { FileManager.default.isExecutableFile(atPath: $0) ? $0 : nil } ?? "/bin/zsh"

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
        proc.terminationHandler = { _ in
            done.signal()
        }

        do {
            try proc.run()
            readGroup.enter()
            DispatchQueue.global(qos: .utility).async {
                captured = outPipe.fileHandleForReading.readDataToEndOfFile()
                readGroup.leave()
            }
            if done.wait(timeout: .now() + 3.0) == .timedOut {
                proc.terminate()
                _ = readGroup.wait(timeout: .now() + 0.5)
            } else {
                _ = readGroup.wait(timeout: .now() + 1.0)
                let entries = captured.split(separator: 0)
                for entry in entries {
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

        return env
    }

    static func buildSubprocessEnvironment(base: [String: String], config: LauncherConfig) -> [String: String] {
        var env = base
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        let pyDir = (config.pythonExecutable as NSString).deletingLastPathComponent

        let priorityDirs = [
            pyDir,
            "\(home)/.cache/dsh-build-tools/node24/node_modules/node-bin-darwin-arm64/bin",
            "\(home)/.cache/dsh-build-tools/node_modules/.bin",
            "\(home)/.local/bin",
            "\(home)/.gemini/antigravity/bin",
            "\(home)/Library/Application Support/Antigravity/bin",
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
}

// MARK: - Service Probing & Graceful Control

struct ClipperBridgeStatus {
    let running: Bool
    let pid: Int32
    let port: Int
    let token: String
    let recordingState: String
}

struct StackStatus {
    let apiRunning: Bool
    let dshRunning: Bool
    let dshUrl: String?
    let clipper: ClipperBridgeStatus
}

enum ServiceControl {
    private static func makeDirectSession(timeout: TimeInterval = 1.8) -> URLSession {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.connectionProxyDictionary = [:]
        cfg.timeoutIntervalForRequest = timeout
        cfg.timeoutIntervalForResource = timeout
        cfg.httpCookieAcceptPolicy = .always
        return URLSession(configuration: cfg)
    }

    private static func syncHttpRequest(
        url: URL,
        method: String = "GET",
        headers: [String: String] = [:],
        body: Data? = nil,
        timeout: TimeInterval = 1.8
    ) -> (status: Int, data: Data) {
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        for (k, v) in headers {
            req.setValue(v, forHTTPHeaderField: k)
        }
        req.httpBody = body

        let sem = DispatchSemaphore(value: 0)
        var resultStatus = 0
        var resultData = Data()
        let session = makeDirectSession(timeout: timeout)
        let task = session.dataTask(with: req) { data, resp, _ in
            if let http = resp as? HTTPURLResponse {
                resultStatus = http.statusCode
            }
            if let data {
                resultData = data
            }
            sem.signal()
        }
        task.resume()
        _ = sem.wait(timeout: .now() + timeout + 0.5)
        session.invalidateAndCancel()
        return (resultStatus, resultData)
    }

    static func isPidAlive(_ pid: Int32) -> Bool {
        guard pid > 0 else { return false }
        if kill(pid, 0) == 0 {
            return true
        }
        return errno == EPERM
    }

    static func discoverDshLoginURL(config: LauncherConfig) -> String? {
        let logPath = (config.runtimeDir as NSString).appendingPathComponent("web-\(config.workspacePort).log")
        guard let text = try? String(contentsOfFile: logPath, encoding: .utf8) else { return nil }
        let pattern = #"^dsh web: (http://127\.0\.0\.1:\#(config.workspacePort)/\S*)"#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.anchorsMatchLines]) else { return nil }
        let nsText = text as NSString
        let matches = regex.matches(in: text, range: NSRange(location: 0, length: nsText.length))
        guard let last = matches.last, last.numberOfRanges >= 2 else { return nil }
        return nsText.substring(with: last.range(at: 1))
    }

    static func probeStack(config: LauncherConfig) -> StackStatus {
        let apiURL = URL(string: "http://127.0.0.1:\(config.apiPort)/api/health")!
        let apiOk = syncHttpRequest(url: apiURL, timeout: 1.5).status == 200

        let dshUrl = discoverDshLoginURL(config: config)
        var dshOk = false
        if let urlStr = dshUrl, let url = URL(string: urlStr) {
            dshOk = syncHttpRequest(url: url, timeout: 1.8).status == 200
        }

        let clipper = probeClipper(config: config)
        return StackStatus(apiRunning: apiOk, dshRunning: dshOk, dshUrl: dshUrl, clipper: clipper)
    }

    static func probeClipper(config: LauncherConfig) -> ClipperBridgeStatus {
        let bridgePath = (config.workspaceRoot as NSString).appendingPathComponent("data/runtime/meetings/recorder-bridge.json")
        guard let data = FileManager.default.contents(atPath: bridgePath),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let port = obj["port"] as? Int,
              let token = obj["token"] as? String else {
            return ClipperBridgeStatus(running: false, pid: 0, port: 0, token: "", recordingState: "idle")
        }
        let pid = Int32((obj["pid"] as? Int) ?? 0)
        if pid > 0 && !isPidAlive(pid) {
            return ClipperBridgeStatus(running: false, pid: 0, port: 0, token: "", recordingState: "idle")
        }
        guard let url = URL(string: "http://127.0.0.1:\(port)/assistant/status") else {
            return ClipperBridgeStatus(running: false, pid: 0, port: 0, token: "", recordingState: "idle")
        }
        let (status, respData) = syncHttpRequest(url: url, headers: ["X-Recorder-Token": token], timeout: 1.5)
        guard status == 200,
              let respObj = try? JSONSerialization.jsonObject(with: respData) as? [String: Any] else {
            return ClipperBridgeStatus(running: false, pid: 0, port: 0, token: "", recordingState: "idle")
        }
        let state = (respObj["recordingState"] as? String) ?? "idle"
        let livePid = Int32((respObj["pid"] as? Int) ?? Int(pid))
        return ClipperBridgeStatus(running: true, pid: livePid, port: port, token: token, recordingState: state)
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

    private static func terminatePid(_ pid: Int32, killGroup: Bool = false, waitSeconds: TimeInterval = 3.5) {
        guard isPidAlive(pid) else { return }
        if killGroup {
            _ = killpg(pid, SIGTERM)
        }
        _ = kill(pid, SIGTERM)
        let deadline = Date().addingTimeInterval(waitSeconds)
        while Date() < deadline && isPidAlive(pid) {
            Thread.sleep(forTimeInterval: 0.1)
        }
    }

    /// Gracefully stops DSH, Library API, and QuickClip. Returns an error message if blocked (e.g. active recording).
    static func stopAllServices(config: LauncherConfig) -> String? {
        let clipper = probeClipper(config: config)
        if clipper.running && clipper.recordingState != "idle" {
            return "当前正在进行会议录音（状态：\(clipper.recordingState)），为防止录音中断已取消停止/重启操作。请先结束录音后再重试。"
        }

        // 1. Stop DSH web server
        let pidFile = (config.runtimeDir as NSString).appendingPathComponent("web-\(config.workspacePort).pid")
        var dshPids = Set<Int32>()
        if let rawPid = try? String(contentsOfFile: pidFile, encoding: .utf8),
           let parsed = Int32(rawPid.trimmingCharacters(in: .whitespacesAndNewlines)),
           parsed > 0 {
            let cmd = commandForPid(parsed)
            if cmd.contains("deepseek-harness") || cmd.contains("dsh") || cmd.contains("bin.js") {
                dshPids.insert(parsed)
            }
        }
        for pid in listeningPids(onPort: config.workspacePort) {
            let cmd = commandForPid(pid)
            if cmd.contains("deepseek-harness") || cmd.contains("dsh") || cmd.contains("bin.js") {
                dshPids.insert(pid)
            }
        }
        for pid in dshPids {
            terminatePid(pid, killGroup: true, waitSeconds: 4.0)
        }

        // 2. Stop Library API server
        for pid in listeningPids(onPort: config.apiPort) {
            let cmd = commandForPid(pid)
            if cmd.contains("backend.cli") {
                terminatePid(pid, killGroup: true, waitSeconds: 4.0)
            }
        }

        // 3. Stop LibraryQuickClip if still alive after DSH exits
        if clipper.running && isPidAlive(clipper.pid) {
            if let quitURL = URL(string: "http://127.0.0.1:\(clipper.port)/assistant/action"),
               let body = try? JSONSerialization.data(withJSONObject: ["action": "quit"]) {
                _ = syncHttpRequest(
                    url: quitURL,
                    method: "POST",
                    headers: [
                        "X-Recorder-Token": clipper.token,
                        "Content-Type": "application/json",
                    ],
                    body: body,
                    timeout: 1.5
                )
            }
            let deadline = Date().addingTimeInterval(2.5)
            while Date() < deadline && isPidAlive(clipper.pid) {
                Thread.sleep(forTimeInterval: 0.1)
            }
            if isPidAlive(clipper.pid) {
                terminatePid(clipper.pid, killGroup: false, waitSeconds: 1.5)
            }
        }

        return nil
    }
}

// MARK: - Lightweight Frosted-Glass Launch HUD

final class LaunchHUDController {
    private let panel: NSPanel
    private let titleLabel: NSTextField
    private let statusLabel: NSTextField
    private let spinner: NSProgressIndicator
    private let checkmarkLabel: NSTextField

    init() {
        let width: CGFloat = 390
        let height: CGFloat = 96
        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let originX = screenFrame.midX - width / 2
        let originY = screenFrame.midY + screenFrame.height * 0.14 - height / 2
        let rect = NSRect(x: originX, y: originY, width: width, height: height)

        panel = NSPanel(
            contentRect: rect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .transient]
        panel.isMovableByWindowBackground = true

        let visual = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        visual.material = .hudWindow
        visual.blendingMode = .behindWindow
        visual.state = .active
        visual.wantsLayer = true
        visual.layer?.cornerRadius = 18
        visual.layer?.masksToBounds = true
        visual.layer?.borderWidth = 0.8
        visual.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor

        let iconView = NSImageView(frame: NSRect(x: 20, y: 20, width: 56, height: 56))
        iconView.image = NSApp.applicationIconImage
        iconView.imageScaling = .scaleProportionallyUpOrDown
        visual.addSubview(iconView)

        titleLabel = NSTextField(labelWithString: "Library Workspace")
        titleLabel.frame = NSRect(x: 88, y: 50, width: 250, height: 22)
        titleLabel.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        titleLabel.textColor = .labelColor
        visual.addSubview(titleLabel)

        statusLabel = NSTextField(labelWithString: "正在启动全部服务…")
        statusLabel.frame = NSRect(x: 88, y: 24, width: 278, height: 20)
        statusLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .regular)
        statusLabel.textColor = .secondaryLabelColor
        statusLabel.lineBreakMode = .byTruncatingTail
        visual.addSubview(statusLabel)

        spinner = NSProgressIndicator(frame: NSRect(x: width - 38, y: 50, width: 18, height: 18))
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.startAnimation(nil)
        visual.addSubview(spinner)

        checkmarkLabel = NSTextField(labelWithString: "✓")
        checkmarkLabel.frame = NSRect(x: width - 40, y: 47, width: 22, height: 24)
        checkmarkLabel.font = NSFont.systemFont(ofSize: 18, weight: .bold)
        checkmarkLabel.textColor = .systemGreen
        checkmarkLabel.alignment = .center
        checkmarkLabel.isHidden = true
        visual.addSubview(checkmarkLabel)

        panel.contentView = visual
    }

    func show(status: String) {
        statusLabel.stringValue = status
        spinner.isHidden = false
        spinner.startAnimation(nil)
        checkmarkLabel.isHidden = true
        panel.orderFrontRegardless()
    }

    func update(status: String) {
        statusLabel.stringValue = status
    }

    func showSuccess(status: String) {
        statusLabel.stringValue = status
        spinner.stopAnimation(nil)
        spinner.isHidden = true
        checkmarkLabel.isHidden = false
    }

    func close() {
        panel.orderOut(nil)
    }
}

// MARK: - App Delegate & Main Flow

struct LaunchOptions {
    var restart = false
    var stopOnly = false
    var showPanel = false
    var noOpen = false
    var noClipper = false
    var checkOnly = false

    static func parse(_ args: [String]) -> LaunchOptions {
        var opts = LaunchOptions()
        for arg in args.dropFirst() {
            switch arg {
            case "--restart": opts.restart = true
            case "--stop": opts.stopOnly = true
            case "--panel": opts.showPanel = true
            case "--no-open": opts.noOpen = true
            case "--no-clipper": opts.noClipper = true
            case "--check": opts.checkOnly = true
            default: break
            }
        }
        return opts
    }
}

final class LauncherAppDelegate: NSObject, NSApplicationDelegate {
    private let options: LaunchOptions
    private var hud: LaunchHUDController?
    private var loginEnv: [String: String] = [:]
    private var config: LauncherConfig!

    init(options: LaunchOptions) {
        self.options = options
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Prevent duplicate concurrent launcher instances
        if let bundleId = Bundle.main.bundleIdentifier {
            let myPid = ProcessInfo.processInfo.processIdentifier
            let others = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
                .filter { $0.processIdentifier != myPid }
            if let existing = others.first {
                existing.activate(options: [])
                NSApp.terminate(nil)
                return
            }
        }

        let optionHeld = NSEvent.modifierFlags.contains(.option)
        loginEnv = EnvironmentHelper.hydrateLoginEnvironment()
        config = LauncherConfig.resolve(env: loginEnv)

        guard FileManager.default.fileExists(atPath: config.launchScriptPath) else {
            showErrorAlert(
                title: "找不到 Library 工作台目录",
                detail: "未找到启动脚本：\(config.launchScriptPath)\n\n请重新运行 code/dsh-workspace/macos-launcher/build_launcher_app.sh 以更新应用路径配置。",
                showLogButton: false
            )
            NSApp.terminate(nil)
            return
        }

        if options.stopOnly {
            performStopOnly()
            return
        }

        if options.restart {
            performLaunch(restartAll: true)
            return
        }

        if optionHeld || options.showPanel {
            presentControlDialog()
            return
        }

        performLaunch(restartAll: false)
    }

    private func presentControlDialog() {
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)

        let status = ServiceControl.probeStack(config: config)
        let apiText = status.apiRunning ? "运行中 (:\(config.apiPort))" : "未运行"
        let dshText = status.dshRunning ? "运行中 (:\(config.workspacePort))" : "未运行"
        let clipText: String
        if status.clipper.running {
            clipText = status.clipper.recordingState == "idle"
                ? "运行中 (PID \(status.clipper.pid))"
                : "录音中 (\(status.clipper.recordingState))"
        } else {
            clipText = "未运行"
        }

        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "Library Workspace 控制面板"
        alert.informativeText = """
        当前服务状态：
        • Library API：\(apiText)
        • DSH 工作台：\(dshText)
        • 桌面悬浮助手：\(clipText)

        提示：平时直接双击应用即可一键启动全部服务；按住 Option (⌥) 双击可打开此控制面板。
        """
        alert.addButton(withTitle: "重启全部服务")
        alert.addButton(withTitle: "打开工作台")
        alert.addButton(withTitle: "停止全部服务")
        alert.addButton(withTitle: "取消")

        let response = alert.runModal()
        switch response {
        case .alertFirstButtonReturn:
            performLaunch(restartAll: true)
        case .alertSecondButtonReturn:
            performLaunch(restartAll: false)
        case .alertThirdButtonReturn:
            performStopOnly()
        default:
            NSApp.terminate(nil)
        }
    }

    private func performStopOnly() {
        let hud = LaunchHUDController()
        self.hud = hud
        hud.show(status: "正在停止 Library 全部服务…")

        DispatchQueue.global(qos: .userInitiated).async {
            let blockErr = ServiceControl.stopAllServices(config: self.config)
            DispatchQueue.main.async {
                if let blockErr {
                    hud.close()
                    self.showErrorAlert(title: "无法停止服务", detail: blockErr, showLogButton: false)
                    NSApp.terminate(nil)
                    return
                }
                hud.showSuccess(status: "已停止 API、工作台与桌面悬浮助手")
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                    NSApp.terminate(nil)
                }
            }
        }
    }

    private func performLaunch(restartAll: Bool) {
        let hud = LaunchHUDController()
        self.hud = hud
        hud.show(status: restartAll ? "正在重启 Library 全部服务…" : "正在检查并启动全部服务…")

        DispatchQueue.global(qos: .userInitiated).async {
            if restartAll {
                if let blockErr = ServiceControl.stopAllServices(config: self.config) {
                    DispatchQueue.main.async {
                        hud.close()
                        self.showErrorAlert(title: "无法重启服务", detail: blockErr, showLogButton: false)
                        NSApp.terminate(nil)
                    }
                    return
                }
                DispatchQueue.main.async {
                    hud.update(status: "正在重新启动 API、DSH 工作台与悬浮助手…")
                }
            } else {
                let probe = ServiceControl.probeStack(config: self.config)
                let initialMsg: String
                if probe.apiRunning && probe.dshRunning {
                    initialMsg = "服务已就绪，正在打开工作台与悬浮助手…"
                } else {
                    initialMsg = "正在启动 API、DSH 工作台与悬浮助手…"
                }
                DispatchQueue.main.async {
                    hud.update(status: initialMsg)
                }
            }

            let result = self.runLaunchPy { line in
                DispatchQueue.main.async {
                    if line.contains("node build.mjs") || line.contains("> build") {
                        hud.update(status: "正在构建工作台前端…")
                    } else if line.contains("Rebuilding LibraryQuickClip.app") {
                        hud.update(status: "检测到更新，正在重新构建悬浮助手…")
                    } else if line.contains("Library Workspace is ready") {
                        hud.update(status: "全部服务启动完成！")
                    }
                }
            }

            DispatchQueue.main.async {
                if result.exitCode == 0 {
                    hud.showSuccess(status: "Library 工作台已就绪（端口 \(self.config.workspacePort)）")
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) {
                        NSApp.terminate(nil)
                    }
                } else {
                    hud.close()
                    let tail = result.output
                        .split(whereSeparator: { $0.isNewline })
                        .suffix(12)
                        .joined(separator: "\n")
                    let detail = """
                    启动脚本退出码：\(result.exitCode)
                    Python：\(self.config.pythonExecutable)
                    工作目录：\(self.config.workspaceRoot)

                    \(tail.isEmpty ? "（无输出，请查看日志文件）" : tail)
                    """
                    self.showErrorAlert(title: "Library 工作台启动失败", detail: detail, showLogButton: true)
                    NSApp.terminate(nil)
                }
            }
        }
    }

    private func runLaunchPy(onLine: @escaping (String) -> Void) -> (exitCode: Int32, output: String) {
        let fm = FileManager.default
        try? fm.createDirectory(
            atPath: config.runtimeDir,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )

        let env = EnvironmentHelper.buildSubprocessEnvironment(base: loginEnv, config: config)
        var args = [
            config.launchScriptPath,
            "--library", config.workspaceRoot,
            "--port", String(config.workspacePort),
        ]
        if options.noOpen {
            args.append("--no-open")
        }
        if options.noClipper {
            args.append("--no-clipper")
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: config.pythonExecutable)
        proc.arguments = args
        proc.currentDirectoryURL = URL(fileURLWithPath: (config.launchScriptPath as NSString).deletingLastPathComponent)
        proc.environment = env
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
            if let chunk = String(data: data, encoding: .utf8) {
                lock.lock()
                collected.append(chunk)
                lineBuffer.append(chunk)
                let lines = lineBuffer.components(separatedBy: "\n")
                lineBuffer = lines.last ?? ""
                let complete = Array(lines.dropLast())
                lock.unlock()
                for line in complete {
                    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty {
                        onLine(trimmed)
                    }
                }
            }
        }

        let header = "=== Library Workspace Launcher (\(ISO8601DateFormatter().string(from: Date()))) ===\n"
            + "python: \(config.pythonExecutable)\n"
            + "args: \(args.joined(separator: " "))\n\n"

        do {
            try proc.run()
            proc.waitUntilExit()
            pipe.fileHandleForReading.readabilityHandler = nil
            let rest = pipe.fileHandleForReading.readDataToEndOfFile()
            if let tail = String(data: rest, encoding: .utf8), !tail.isEmpty {
                lock.lock()
                collected.append(tail)
                lock.unlock()
            }
            let fullLog = header + collected + "\n[exit \(proc.terminationStatus)]\n"
            try? fullLog.write(toFile: config.launcherLogPath, atomically: true, encoding: .utf8)
            return (proc.terminationStatus, collected)
        } catch {
            pipe.fileHandleForReading.readabilityHandler = nil
            let errText = "无法执行启动命令：\(error.localizedDescription)"
            try? (header + errText + "\n").write(toFile: config.launcherLogPath, atomically: true, encoding: .utf8)
            return (-1, errText)
        }
    }

    private func showErrorAlert(title: String, detail: String, showLogButton: Bool) {
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = title
        alert.informativeText = detail
        if showLogButton {
            alert.addButton(withTitle: "查看日志")
            alert.addButton(withTitle: "关闭")
        } else {
            alert.addButton(withTitle: "关闭")
        }
        let resp = alert.runModal()
        if showLogButton && resp == .alertFirstButtonReturn {
            NSWorkspace.shared.open(URL(fileURLWithPath: config.launcherLogPath))
        }
    }
}

// MARK: - Entry Point

let options = LaunchOptions.parse(CommandLine.arguments)

if options.checkOnly {
    let loginEnv = EnvironmentHelper.hydrateLoginEnvironment()
    let config = LauncherConfig.resolve(env: loginEnv)
    let subEnv = EnvironmentHelper.buildSubprocessEnvironment(base: loginEnv, config: config)
    let status = ServiceControl.probeStack(config: config)
    let payload: [String: Any] = [
        "workspaceRoot": config.workspaceRoot,
        "launchScriptExists": FileManager.default.fileExists(atPath: config.launchScriptPath),
        "pythonExecutable": config.pythonExecutable,
        "workspacePort": config.workspacePort,
        "apiPort": config.apiPort,
        "apiRunning": status.apiRunning,
        "dshRunning": status.dshRunning,
        "clipperRunning": status.clipper.running,
        "clipperPid": status.clipper.pid,
        "clipperRecordingState": status.clipper.recordingState,
        "pathHead": Array((subEnv["PATH"] ?? "").split(separator: ":").prefix(6).map(String.init)),
    ]
    if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys]),
       let text = String(data: data, encoding: .utf8) {
        print(text)
    }
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = LauncherAppDelegate(options: options)
app.delegate = delegate
app.run()
