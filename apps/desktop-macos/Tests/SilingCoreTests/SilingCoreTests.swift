import AppKit
import Foundation
import ImageIO
import SilingCore

private var passed = 0
private var failed = 0

private func check(_ condition: @autoclosure () -> Bool, _ message: String, file: String = #file, line: Int = #line) {
    if !condition() {
        fputs("  FAIL (\(file):\(line)): \(message)\n", stderr)
        failed += 1
    }
}

private func runTest(_ name: String, _ body: () throws -> Void) {
    let beforeFail = failed
    do {
        try body()
    } catch {
        fputs("  ERROR in \(name): \(error)\n", stderr)
        failed += 1
    }
    if failed == beforeFail {
        passed += 1
        print("✔ \(name)")
    } else {
        print("✖ \(name)")
    }
}

runTest("parseLatestLoginURL extracts the newest loopback token URL for matching port") {
    let log = """
    [boot] starting dsh web
    dsh web: http://127.0.0.1:3082/?token=OLD_TOKEN_111111
    [restart] reloading
    dsh web: http://127.0.0.1:3082/?token=NEW_TOKEN_abcdef123456
    """
    let url = ClipperConfig.parseLatestLoginURL(from: log, port: 3082)
    check(url?.absoluteString == "http://127.0.0.1:3082/?token=NEW_TOKEN_abcdef123456", "expected latest 3082 URL")
    check(ClipperConfig.parseLatestLoginURL(from: log, port: 3081) == nil, "should not match wrong port")
}

runTest("detectPaths resolves linked git worktree to main Library root and saves config") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("quickclip-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let mainRepo = tempDir.appendingPathComponent("Library", isDirectory: true)
    let worktree = mainRepo.appendingPathComponent(".worktrees/quick-clip", isDirectory: true)
    try FileManager.default.createDirectory(at: mainRepo.appendingPathComponent("code/backend"), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: worktree.appendingPathComponent("code/dsh-workspace"), withIntermediateDirectories: true)
    try "#!/usr/bin/env python3\n".write(
        to: worktree.appendingPathComponent("code/dsh-workspace/launch.py"),
        atomically: true,
        encoding: .utf8
    )
    try "gitdir: ../../.git/worktrees/quick-clip\n".write(
        to: worktree.appendingPathComponent(".git"),
        atomically: true,
        encoding: .utf8
    )

    let detected = ClipperConfig.detectPaths(from: worktree.appendingPathComponent("code/mac-clipper/build").path)
    check(URL(fileURLWithPath: detected.checkout).standardizedFileURL.path == worktree.standardizedFileURL.path, "checkout mismatch")
    check(URL(fileURLWithPath: detected.library).standardizedFileURL.path == mainRepo.standardizedFileURL.path, "library root mismatch")

    let cfg = ClipperConfig(workspaceCheckout: detected.checkout, libraryRoot: detected.library, port: 3082)
    let cfgFile = tempDir.appendingPathComponent("config.json")
    try cfg.save(to: cfgFile)
    let loaded = ClipperConfig.loadSavedConfig(from: cfgFile)
    check(loaded == cfg, "config round-trip failed")
    check(cfg.isLinkedWorktree, "expected linked worktree")
}

runTest("detectPaths falls back to Info.plist defaults when installed in ~/Applications outside the repo") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("quickclip-canonical-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let fakeApplications = tempDir.appendingPathComponent("Applications/Siling.app", isDirectory: true)
    let fakeRepo = tempDir.appendingPathComponent("Library", isDirectory: true)
    try FileManager.default.createDirectory(at: fakeApplications, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: fakeRepo.appendingPathComponent("code/backend"), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: fakeRepo.appendingPathComponent("code/dsh-workspace"), withIntermediateDirectories: true)
    try "#!/usr/bin/env python3\n".write(
        to: fakeRepo.appendingPathComponent("code/dsh-workspace/launch.py"),
        atomically: true,
        encoding: .utf8
    )

    let detected = ClipperConfig.detectPaths(
        from: fakeApplications.path,
        bundleInfo: [
            "SilingDefaultCheckout": fakeRepo.path,
            "SilingDefaultRoot": fakeRepo.path,
        ]
    )
    check(URL(fileURLWithPath: detected.checkout).standardizedFileURL.path == fakeRepo.standardizedFileURL.path, "fallback checkout mismatch")
    check(URL(fileURLWithPath: detected.library).standardizedFileURL.path == fakeRepo.standardizedFileURL.path, "fallback library mismatch")
}

runTest("offline queue persists multiple rich clip payloads safely") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("quickclip-queue-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let cfg = ClipperConfig(
        workspaceCheckout: tempDir.path,
        libraryRoot: tempDir.path,
        port: 3089,
        autoStartWorkspace: false
    )
    let client = DshClient(config: cfg)

    let p1 = CapturedClipPayload(
        html: "<table><tr><th>A</th></tr><tr><td>1</td></tr></table>",
        text: "A 1",
        appName: "Google Chrome",
        bundleId: "com.google.Chrome",
        windowTitle: "ChatGPT",
        url: "https://chatgpt.com/c/1"
    )
    let p2 = CapturedClipPayload(
        html: "",
        text: "Claude Code terminal output",
        appName: "Ghostty",
        bundleId: "com.mitchellh.ghostty"
    )

    try client.enqueueOffline(p1)
    try client.enqueueOffline(p2)
    let items = client.readOfflineQueue()
    check(items.count == 2, "expected 2 queued items, got \(items.count)")
    check(items.first == p1, "first queued item mismatch")
    check(items.last == p2, "second queued item mismatch")
}

runTest("ClipboardSnapshot reads public.html + plain text and restores original clipboard") {
    let pb = NSPasteboard.withUniqueName()
    defer { pb.releaseGlobally() }

    pb.clearContents()
    let originalItem = NSPasteboardItem()
    originalItem.setString("original clipboard text", forType: .string)
    pb.writeObjects([originalItem])

    let snapshot = ClipboardSnapshot.capture(from: pb)

    pb.clearContents()
    let richItem = NSPasteboardItem()
    richItem.setString("<table><tr><th>Col</th></tr><tr><td>Val</td></tr></table>", forType: .html)
    richItem.setString("Col Val", forType: .string)
    pb.writeObjects([richItem])

    let rich = ClipboardSnapshot.readRichContent(from: pb)
    check(rich.html.contains("<table>"), "HTML table not read from pasteboard")
    check(rich.text == "Col Val", "plain text not read from pasteboard")

    snapshot.restore(to: pb)
    check(pb.string(forType: .string) == "original clipboard text", "original plain text not restored")
    check(pb.string(forType: .html) == nil, "stale HTML should not remain after restore")
}

runTest("DshClient exchanges loopback token cookie, posts rich HTML clip to real registerClip, and flushes offline queue") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("quickclip-e2e-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    // Locate workspace clip.mjs relative to this test file
    let thisFile = URL(fileURLWithPath: #filePath)
    let repoRoot = thisFile.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let clipModuleURL = repoRoot.appendingPathComponent("apps/workspace/workspace/capture/clip.mjs")
    check(FileManager.default.fileExists(atPath: clipModuleURL.path), "clip.mjs not found at \(clipModuleURL.path)")

    // Spin up a real loopback Node server wrapping registerClip with DSH-identical 303 Set-Cookie auth
    let serverScript = """
    import { createServer } from 'node:http'
    import { registerClip } from '\(clipModuleURL.path)'
    let clipHandler
    registerClip(
      {
        connection: { fetch: { register: (r) => { if (r.path === '/api/siling.clip') clipHandler = r.fetch } } },
        systemPrompt: { context() {} },
        tools: { register() {} },
      },
      { root: '\(tempDir.path)' },
      () => true,
      (s) => s,
      { storageDir: '\(tempDir.path)/clips' },
    )
    const token = 'TEST_TOKEN_12345'
    const cookieVal = 'dsh_owner=VALID_COOKIE_XYZ'
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/' && url.searchParams.get('token') === token) {
        res.writeHead(303, {
          Location: './',
          'Set-Cookie': cookieVal + '; Path=/; HttpOnly; SameSite=Strict',
        })
        res.end()
        return
      }
      if (req.headers.cookie !== cookieVal) {
        res.writeHead(401)
        res.end('unauthorized')
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/siling.clip') {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const body = Buffer.concat(chunks).toString('utf8')
        const out = await clipHandler(new Request('http://127.0.0.1/api/siling.clip', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        }))
        res.writeHead(out.status, { 'Content-Type': 'application/json' })
        res.end(await out.text())
        return
      }
      res.writeHead(404)
      res.end()
    })
    server.listen(0, '127.0.0.1', () => {
      console.log('PORT:' + server.address().port)
    })
    """

    let scriptFile = tempDir.appendingPathComponent("server.mjs")
    try serverScript.write(to: scriptFile, atomically: true, encoding: .utf8)

    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    proc.arguments = ["node", scriptFile.path]
    let outPipe = Pipe()
    proc.standardOutput = outPipe
    proc.standardError = FileHandle.standardError
    try proc.run()
    defer {
        proc.terminate()
        proc.waitUntilExit()
    }

    var port = 0
    var buf = ""
    let deadline = Date().addingTimeInterval(5)
    while Date() < deadline && port == 0 {
        let data = outPipe.fileHandleForReading.availableData
        if let chunk = String(data: data, encoding: .utf8) {
            buf += chunk
            if let range = buf.range(of: "PORT:") {
                let tail = buf[range.upperBound...].split(separator: "\n").first ?? ""
                if let parsed = Int(tail.trimmingCharacters(in: .whitespacesAndNewlines)) {
                    port = parsed
                }
            }
        }
    }
    check(port > 0, "failed to start test loopback Node server")

    let cfg = ClipperConfig(
        workspaceCheckout: tempDir.path,
        libraryRoot: tempDir.path,
        port: port,
        autoStartWorkspace: false
    )
    try FileManager.default.createDirectory(at: cfg.runtimeDirectory, withIntermediateDirectories: true)
    try "dsh web: http://127.0.0.1:\(port)/?token=TEST_TOKEN_12345\n".write(
        to: cfg.webLogURL,
        atomically: true,
        encoding: .utf8
    )

    let client = DshClient(config: cfg)
    let sema = DispatchSemaphore(value: 0)
    var asyncError: Error?
    var addResp: ClipAddResponse?
    var flushedCount = 0

    Task {
        do {
            let clip = CapturedClipPayload(
                html: "<table><thead><tr><th>模型</th><th>表现</th></tr></thead><tbody><tr><td>VLA</td><td>强</td></tr></tbody></table>",
                text: "模型 表现 VLA 强",
                appName: "Google Chrome",
                bundleId: "com.google.Chrome",
                windowTitle: "ChatGPT - Robot Policy",
                url: "https://chatgpt.com/c/test-e2e"
            )
            addResp = try await client.addClip(clip)
            try client.enqueueOffline(CapturedClipPayload(
                html: "",
                text: "第二条离线补充片段",
                appName: "Codex"
            ))
            flushedCount = await client.flushOfflineQueue()
        } catch {
            asyncError = error
        }
        sema.signal()
    }

    let waited = sema.wait(timeout: .now() + 8)
    check(waited == .success, "async E2E HTTP check timed out")
    check(asyncError == nil, "unexpected E2E error: \(String(describing: asyncError))")
    check(addResp?.label == "ChatGPT", "expected ChatGPT label, got \(String(describing: addResp?.label))")
    check(addResp?.features.contains("table") == true, "expected table feature preserved")
    check(addResp?.count == 1, "expected count == 1")
    check(flushedCount == 1, "expected 1 offline clip flushed")
    check(client.readOfflineQueue().isEmpty, "offline queue should be empty after flush")
    check(client.isPortListening(), "expected loopback port to report listening while server runs")
}

runTest("DoubleTapDetector handles Cmd+C x2, Cmd+X x2, auto-repeat, timeout, and triple-tap safely") {
    let det = DoubleTapDetector(thresholdMs: 420)

    // Single Cmd+C -> none; second Cmd+C within 200ms -> trigger; third tap -> reset (none)
    check(det.handleKeyDown(keyCode: 8, commandOnly: true, isAutoRepeat: false, timestamp: 10.0) == .none, "tap 1 C")
    check(det.handleKeyDown(keyCode: 8, commandOnly: true, isAutoRepeat: true, timestamp: 10.1) == .none, "autorepeat ignored")
    check(det.handleKeyDown(keyCode: 8, commandOnly: true, isAutoRepeat: false, timestamp: 10.2) == .doubleCommandC, "tap 2 C triggers")
    check(det.handleKeyDown(keyCode: 8, commandOnly: true, isAutoRepeat: false, timestamp: 10.35) == .none, "tap 3 C starts fresh")

    // Slow Cmd+C (>420ms) does not fire
    check(det.handleKeyDown(keyCode: 8, commandOnly: true, isAutoRepeat: false, timestamp: 11.0) == .none, "slow C should not fire")

    // Interleaved Cmd+C then Cmd+X cancels C and arms X
    check(det.handleKeyDown(keyCode: 7, commandOnly: true, isAutoRepeat: false, timestamp: 11.1) == .none, "tap 1 X")
    check(det.handleKeyDown(keyCode: 7, commandOnly: true, isAutoRepeat: false, timestamp: 11.35) == .doubleCommandX, "tap 2 X triggers")

    // Extra modifiers (e.g. Shift+Cmd+X) reset state and do not trigger
    check(det.handleKeyDown(keyCode: 7, commandOnly: true, isAutoRepeat: false, timestamp: 12.0) == .none, "arm X")
    check(det.handleKeyDown(keyCode: 7, commandOnly: false, isAutoRepeat: false, timestamp: 12.1) == .none, "extra modifier cancels")
    check(det.handleKeyDown(keyCode: 7, commandOnly: true, isAutoRepeat: false, timestamp: 12.2) == .none, "must re-arm after cancel")
}

runTest("parseCLIArgs and webClipSectionURL bind DSH lifecycle and preserve #section=clip") {
    let base = ClipperConfig(workspaceCheckout: "/tmp/wt", libraryRoot: "/tmp/lib", port: 3081)
    let parsed = ClipperConfig.parseCLIArgs(
        ["Siling", "--port", "3082", "--dsh-pid", "12345", "--follow-dsh", "--mode", "web"],
        base: base
    )
    check(parsed.config.port == 3082, "port override")
    check(parsed.dshPid == 12345, "dsh pid")
    check(parsed.config.followDshLifecycle == true, "followDshLifecycle")
    check(parsed.config.autoStartWorkspace == false, "autoStart disabled when following DSH")
    check(parsed.config.openMode == "web", "web openMode")

    let login = URL(string: "http://127.0.0.1:3082/?token=ABC")!
    check(
        parsed.config.webClipSectionURL(loginURL: login).absoluteString == "http://127.0.0.1:3082/?token=ABC#section=clip",
        "section hash appended"
    )
    check(
        parsed.config.webMeetingSectionURL(loginURL: login).absoluteString == "http://127.0.0.1:3082/?token=ABC#section=meeting",
        "meeting section hash appended"
    )

    let hideParsed = ClipperConfig.parseCLIArgs(["Siling", "--hide-dock"], base: base)
    check(hideParsed.config.showFloatingDock == false, "--hide-dock should disable showFloatingDock")
    let showParsed = ClipperConfig.parseCLIArgs(["Siling", "--show-dock"], base: hideParsed.config)
    check(showParsed.config.showFloatingDock == true, "--show-dock should enable showFloatingDock")
    check(base.autoLaunchOnWorkspaceStart == true, "autoLaunchOnWorkspaceStart defaults to true")

    let nativeParsed = ClipperConfig.parseCLIArgs(
        ["Siling", "--mode", "native", "--open-workspace", "--workspace-hash", "#workspace=mail&thread=t1"],
        base: base
    )
    check(nativeParsed.config.openMode == "native", "--mode native should set openMode=native")
    check(nativeParsed.config.isNativeWindowMode == true, "isNativeWindowMode should be true")
    check(nativeParsed.openWorkspaceOnLaunch == true, "--open-workspace sets openWorkspaceOnLaunch")
    check(nativeParsed.initialWorkspaceFragment == "#workspace=mail&thread=t1", "--workspace-hash preserved")
    check(
        nativeParsed.config.workspaceURL(fragment: "workspace=agents").absoluteString == "http://127.0.0.1:3081/#workspace=agents",
        "workspaceURL normalizes missing leading #"
    )
    check(
        ClipperConfig.agentsWorkspaceFragment(sessionKey: "dsh:local:abc") == "#workspace=agents&session=dsh%3Alocal%3Aabc",
        "agentsWorkspaceFragment encodes session key"
    )
    check(
        ClipperConfig.mailWorkspaceFragment(threadId: "th_123") == "#workspace=mail&thread=th_123",
        "mailWorkspaceFragment builds mail thread fragment"
    )

    let loginParsed = ClipperConfig.parseCLIArgs(
        ["Siling", "--from-login-item", "--open-settings"],
        base: base
    )
    check(loginParsed.launchedFromLoginItem == true, "--from-login-item parsed")
    check(loginParsed.openSettingsOnLaunch == true, "--open-settings parsed")
    check(loginParsed.explicitFollowerMode == false, "standalone launch is not follower mode")
    check(parsed.explicitFollowerMode == true, "--follow-dsh marks explicitFollowerMode")
}

runTest("LoginItemManager installs, updates silent mode, and removes LaunchAgent plist safely") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("siling-login-item-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let mgr = LoginItemManager(launchAgentsDir: tempDir, label: "com.siling.test")
    check(mgr.isEnabled() == false, "initially disabled")

    try mgr.setEnabled(true, appPath: "/Applications/Siling.app", silent: true)
    check(mgr.isEnabled() == true, "enabled after install")
    check(mgr.configuredAppPath() == "/Applications/Siling.app", "app path recorded in plist")
    let plistSilent = mgr.readPlist()
    let argsSilent = plistSilent?["ProgramArguments"] as? [String] ?? []
    check(argsSilent.contains("-g"), "silent login item includes -g flag")
    check(argsSilent.contains("--from-login-item"), "login item includes --from-login-item")

    try mgr.setEnabled(true, appPath: "/Applications/Siling.app", silent: false)
    let argsVisible = (mgr.readPlist()?["ProgramArguments"] as? [String]) ?? []
    check(!argsVisible.contains("-g"), "non-silent login item omits -g flag")

    try mgr.setEnabled(false, appPath: "/Applications/Siling.app", silent: true)
    check(mgr.isEnabled() == false, "plist removed when disabled")
}

runTest("LocalStackManager resolves Python executable and builds hydrated subprocess PATH") {
    let fakePy = "/usr/bin/python3"
    let resolved = LocalStackManager.resolvePythonExecutable(
        env: ["SILING_PYTHON": fakePy],
        bundleInfo: nil,
        homeDir: "/nonexistent-home"
    )
    check(resolved == fakePy, "env SILING_PYTHON honored")

    let subEnv = LocalStackManager.buildSubprocessEnvironment(
        base: ["PATH": "/usr/bin:/bin"],
        pythonExecutable: fakePy,
        homeDir: "/nonexistent-home"
    )
    check((subEnv["PATH"] ?? "").contains("/usr/bin"), "PATH preserves system bins")
    check(subEnv["PYTHONUNBUFFERED"] == "1", "PYTHONUNBUFFERED set")
}

runTest("RecorderBridgeServer.stop preserves bridge file owned by a newer instance") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("siling-bridge-handoff-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let bridgeFile = tempDir.appendingPathComponent("recorder-bridge.json")
    let handlers = RecorderBridgeServer.Handlers(
        onStatus: { ["state": "idle"] },
        onStart: { _, _, _ in [:] },
        onPause: { [:] },
        onResume: { [:] },
        onStop: { [:] }
    )
    let oldServer = RecorderBridgeServer(bridgeFileURL: bridgeFile, handlers: handlers)
    try oldServer.start()
    let newServer = RecorderBridgeServer(bridgeFileURL: bridgeFile, handlers: handlers)
    try newServer.start()
    let expectedNewInfo = try JSONDecoder().decode(RecorderBridgeInfo.self, from: Data(contentsOf: bridgeFile))

    // Retiring oldServer must NOT delete newServer's bridge file
    oldServer.stop()
    check(FileManager.default.fileExists(atPath: bridgeFile.path), "bridge file must survive retiring server stop")
    let data = try Data(contentsOf: bridgeFile)
    let info = try JSONDecoder().decode(RecorderBridgeInfo.self, from: data)
    check(info.token == expectedNewInfo.token && info.port == newServer.boundPort, "bridge file still belongs to newServer")

    // Stopping owning newServer cleans it up cleanly
    newServer.stop()
    check(!FileManager.default.fileExists(atPath: bridgeFile.path), "owning server stop cleans up bridge file")
}

runTest("PCM16WavWriter resamples stereo 48kHz floats into valid 16kHz mono PCM16 WAV") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("quickclip-wav-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let wavURL = tempDir.appendingPathComponent("sample.wav")
    let writer = try PCM16WavWriter(url: wavURL, sampleRate: 16000)
    // 0.5 second stereo 48kHz sine wave -> should resample to ~8000 mono 16-bit frames (16000 bytes + 44 header)
    let frames48k = 24000
    var stereo = [Float](repeating: 0, count: frames48k * 2)
    for i in 0..<frames48k {
        let v = Float(sin(2.0 * Double.pi * 440.0 * Double(i) / 48000.0) * 0.4)
        stereo[i * 2] = v
        stereo[i * 2 + 1] = v
    }
    writer.append(floatSamples: stereo, inputSampleRate: 48000, inputChannels: 2)
    writer.close()

    let data = try Data(contentsOf: wavURL)
    check(data.count == 44 + 8000 * 2, "expected 16044 bytes, got \(data.count)")
    check(String(data: data[0..<4], encoding: .ascii) == "RIFF", "missing RIFF header")
    check(String(data: data[8..<12], encoding: .ascii) == "WAVE", "missing WAVE header")
    let dataChunkSize = data.subdata(in: 40..<44).withUnsafeBytes { $0.load(as: UInt32.self).littleEndian }
    check(dataChunkSize == 16000, "expected data chunk size 16000, got \(dataChunkSize)")
}

runTest("RecorderBridgeServer enforces token auth and handles status/start/stop RPCs over 127.0.0.1") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("quickclip-bridge-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let bridgeFile = tempDir.appendingPathComponent("recorder-bridge.json")
    var state = "idle"
    let server = RecorderBridgeServer(
        bridgeFileURL: bridgeFile,
        handlers: RecorderBridgeServer.Handlers(
            onStatus: { ["state": state, "elapsedMs": 1200] },
            onStart: { mid, mode, _ in
                state = "recording"
                return ["state": state, "meetingId": mid, "mode": mode]
            },
            onPause: { state = "paused"; return ["state": state] },
            onResume: { state = "recording"; return ["state": state] },
            onStop: { state = "idle"; return ["state": state, "durationMs": 1200] }
        )
    )
    try server.start()
    defer { server.stop() }

    let info = try JSONDecoder().decode(RecorderBridgeInfo.self, from: Data(contentsOf: bridgeFile))
    check(info.port == server.boundPort && info.port > 0, "valid ephemeral port written")

    let sema = DispatchSemaphore(value: 0)
    var unauthorizedStatus = 0
    var startResult: [String: Any] = [:]
    var stopResult: [String: Any] = [:]

    Task {
        let base = URL(string: "http://127.0.0.1:\(info.port)")!
        var badReq = URLRequest(url: base.appendingPathComponent("status"))
        badReq.setValue("wrong-token", forHTTPHeaderField: "X-Recorder-Token")
        if let (_, resp) = try? await URLSession.shared.data(for: badReq),
           let http = resp as? HTTPURLResponse {
            unauthorizedStatus = http.statusCode
        }

        var startReq = URLRequest(url: base.appendingPathComponent("start"))
        startReq.httpMethod = "POST"
        startReq.setValue(info.token, forHTTPHeaderField: "X-Recorder-Token")
        startReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        startReq.httpBody = try? JSONSerialization.data(withJSONObject: [
            "meetingId": "meeting-test-1",
            "mode": "dual",
            "outputDir": tempDir.path,
        ])
        if let (d, _) = try? await URLSession.shared.data(for: startReq),
           let json = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
            startResult = json
        }

        var stopReq = URLRequest(url: base.appendingPathComponent("stop"))
        stopReq.httpMethod = "POST"
        stopReq.setValue(info.token, forHTTPHeaderField: "X-Recorder-Token")
        if let (d, _) = try? await URLSession.shared.data(for: stopReq),
           let json = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
            stopResult = json
        }
        sema.signal()
    }

    check(sema.wait(timeout: .now() + 5) == .success, "bridge RPC timed out")
    check(unauthorizedStatus == 401, "expected 401 for bad token, got \(unauthorizedStatus)")
    check((startResult["meetingId"] as? String) == "meeting-test-1", "start RPC returned meetingId")
    check((stopResult["durationMs"] as? Int) == 1200, "stop RPC returned durationMs")
}

runTest("RecorderBridgeServer handles assistant status, live config updates, and actions") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("quickclip-assistant-bridge-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let bridgeFile = tempDir.appendingPathComponent("recorder-bridge.json")
    var showDock = true
    var openMode = "web"
    var lastAction = ""

    let server = RecorderBridgeServer(
        bridgeFileURL: bridgeFile,
        handlers: RecorderBridgeServer.Handlers(
            onStatus: { ["state": "idle"] },
            onStart: { _, _, _ in ["state": "recording"] },
            onPause: { ["state": "paused"] },
            onResume: { ["state": "recording"] },
            onStop: { ["state": "idle"] },
            onAssistantStatus: {
                ["running": true, "supportsLiveControl": true, "dockVisible": showDock, "showFloatingDock": showDock, "openMode": openMode]
            },
            onAssistantConfig: { patch in
                if let d = patch["showFloatingDock"] as? Bool { showDock = d }
                if let m = patch["openMode"] as? String { openMode = m }
                return ["running": true, "dockVisible": showDock, "showFloatingDock": showDock, "openMode": openMode]
            },
            onAssistantAction: { action, _ in
                lastAction = action
                return ["ok": true, "action": action]
            }
        )
    )
    try server.start()
    defer { server.stop() }

    let info = try JSONDecoder().decode(RecorderBridgeInfo.self, from: Data(contentsOf: bridgeFile))
    let sema = DispatchSemaphore(value: 0)
    var statusResult: [String: Any] = [:]
    var configResult: [String: Any] = [:]
    var actionResult: [String: Any] = [:]

    Task {
        let base = URL(string: "http://127.0.0.1:\(info.port)")!

        var stReq = URLRequest(url: base.appendingPathComponent("assistant/status"))
        stReq.setValue(info.token, forHTTPHeaderField: "X-Recorder-Token")
        if let (d, _) = try? await URLSession.shared.data(for: stReq),
           let json = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
            statusResult = json
        }

        var cfgReq = URLRequest(url: base.appendingPathComponent("assistant/config"))
        cfgReq.httpMethod = "POST"
        cfgReq.setValue(info.token, forHTTPHeaderField: "X-Recorder-Token")
        cfgReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        cfgReq.httpBody = try? JSONSerialization.data(withJSONObject: [
            "showFloatingDock": false,
            "openMode": "panel",
        ])
        if let (d, _) = try? await URLSession.shared.data(for: cfgReq),
           let json = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
            configResult = json
        }

        var actReq = URLRequest(url: base.appendingPathComponent("assistant/action"))
        actReq.httpMethod = "POST"
        actReq.setValue(info.token, forHTTPHeaderField: "X-Recorder-Token")
        actReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        actReq.httpBody = try? JSONSerialization.data(withJSONObject: ["action": "openPanel"])
        if let (d, _) = try? await URLSession.shared.data(for: actReq),
           let json = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
            actionResult = json
        }
        sema.signal()
    }

    check(sema.wait(timeout: .now() + 5) == .success, "assistant bridge RPC timed out")
    check((statusResult["supportsLiveControl"] as? Bool) == true, "assistant status reports live control")
    check((configResult["showFloatingDock"] as? Bool) == false, "assistant config toggled dock off")
    check((configResult["openMode"] as? String) == "panel", "assistant config switched openMode")
    check((actionResult["action"] as? String) == "openPanel" && lastAction == "openPanel", "assistant action executed")
}

runTest("DockDragGestureTracker triggers action on short press with minor pointer jitter") {
    var tracker = DockDragGestureTracker(policy: DockPressDragPolicy(longPressDuration: 0.24, dragDistanceThreshold: 5.0))
    let start = tracker.beginPress(
        at: CGPoint(x: 400, y: 300),
        windowOrigin: CGPoint(x: 360, y: 280),
        timestamp: 10.00,
        hasActionTarget: true
    )
    check(start == .unchanged, "button press should start pending")
    check(tracker.phase == .pendingAction, "phase should be pendingAction")
    check(abs((tracker.remainingLongPressInterval(at: 10.10) ?? -1) - 0.14) < 0.0001, "remaining interval mismatch")

    // Small 3pt hand jitter before threshold must stay pending
    let jitter = tracker.handleDrag(to: CGPoint(x: 403, y: 300), timestamp: 10.08)
    check(jitter == .unchanged, "minor jitter should not enter drag")
    check(tracker.phase == .pendingAction, "phase should remain pendingAction after minor jitter")

    let outcome = tracker.handleRelease(at: CGPoint(x: 403, y: 301), timestamp: 10.12)
    check(outcome == .triggerShortPressAction, "short press must trigger button action")
    check(tracker.phase == .idle, "tracker should reset to idle after release")
    check(tracker.remainingLongPressInterval(at: 10.13) == nil, "idle tracker has no remaining interval")
}

runTest("DockDragGestureTracker prioritizes dragging after long-press even without moving") {
    var tracker = DockDragGestureTracker(policy: DockPressDragPolicy(longPressDuration: 0.24, dragDistanceThreshold: 5.0))
    tracker.beginPress(
        at: CGPoint(x: 500, y: 400),
        windowOrigin: CGPoint(x: 450, y: 380),
        timestamp: 20.00,
        hasActionTarget: true
    )

    check(tracker.handleTick(at: CGPoint(x: 500, y: 400), timestamp: 20.20) == .unchanged, "should stay pending before longPressDuration")

    let promoted = tracker.handleTick(at: CGPoint(x: 500, y: 400), timestamp: 20.24)
    check(promoted == .enteredDrag(windowOrigin: CGPoint(x: 450, y: 380)), "long-press must enter drag mode")
    check(tracker.phase == .dragging, "phase should be dragging after long-press")
    check(tracker.remainingLongPressInterval(at: 20.25) == nil, "dragging phase has no remaining interval")

    let moved = tracker.handleDrag(to: CGPoint(x: 580, y: 340), timestamp: 20.30)
    check(moved == .moved(windowOrigin: CGPoint(x: 530, y: 320)), "drag delta should move window origin 1:1")

    let release = tracker.handleRelease(at: CGPoint(x: 580, y: 340), timestamp: 20.36)
    check(release == .finishedDrag(windowOrigin: CGPoint(x: 530, y: 320)), "release after drag must finish drag, not click")

    // Long-press released without moving and without an explicit tick must still avoid clicking
    tracker.beginPress(
        at: CGPoint(x: 100, y: 100),
        windowOrigin: CGPoint(x: 80, y: 80),
        timestamp: 30.00,
        hasActionTarget: true
    )
    let holdOnlyRelease = tracker.handleRelease(at: CGPoint(x: 100, y: 100), timestamp: 30.30)
    check(holdOnlyRelease == .finishedDrag(windowOrigin: CGPoint(x: 80, y: 80)), "long-press release must not trigger button action")
}

runTest("DockDragGestureTracker promotes fast drag beyond threshold and supports background drag and cancel") {
    var tracker = DockDragGestureTracker(policy: DockPressDragPolicy(longPressDuration: 0.24, dragDistanceThreshold: 5.0))
    tracker.beginPress(
        at: CGPoint(x: 200, y: 200),
        windowOrigin: CGPoint(x: 150, y: 170),
        timestamp: 40.00,
        hasActionTarget: true
    )

    // Fast movement exceeding 5pt within 40ms immediately enters drag
    let fastDrag = tracker.handleDrag(to: CGPoint(x: 208, y: 200), timestamp: 40.04)
    check(fastDrag == .enteredDrag(windowOrigin: CGPoint(x: 158, y: 170)), "fast movement >= threshold should immediately enter drag")
    check(tracker.cancel() == CGPoint(x: 150, y: 170), "canceling active drag should return initial window origin")
    check(tracker.phase == .idle, "cancel should reset phase to idle")

    // Pressing non-interactive dock background enters drag immediately without waiting
    let bgStart = tracker.beginPress(
        at: CGPoint(x: 300, y: 300),
        windowOrigin: CGPoint(x: 260, y: 280),
        timestamp: 50.00,
        hasActionTarget: false
    )
    check(bgStart == .enteredDrag(windowOrigin: CGPoint(x: 260, y: 280)), "background press should enter drag immediately")
    let bgMove = tracker.handleDrag(to: CGPoint(x: 310, y: 325), timestamp: 50.02)
    check(bgMove == .moved(windowOrigin: CGPoint(x: 270, y: 305)), "background drag should track immediately")
    let bgEnd = tracker.handleRelease(at: CGPoint(x: 310, y: 325), timestamp: 50.05)
    check(bgEnd == .finishedDrag(windowOrigin: CGPoint(x: 270, y: 305)), "background release should finish drag")

    // Canceling a pending button press returns nil (window never moved)
    tracker.beginPress(
        at: CGPoint(x: 10, y: 10),
        windowOrigin: CGPoint(x: 0, y: 0),
        timestamp: 60.00,
        hasActionTarget: true
    )
    check(tracker.cancel() == nil, "canceling pending press should not report a restored origin")
}

runTest("ClipperConfig mailNotificationsEnabled and webMailWorkspaceURL support deep thread links") {
    let base = ClipperConfig(workspaceCheckout: "/tmp/wt", libraryRoot: "/tmp/lib", port: 3081)
    check(base.mailNotificationsEnabled == true, "mailNotificationsEnabled should default to true")

    let login = URL(string: "http://127.0.0.1:3081/?token=XYZ")!
    check(
        base.webMailWorkspaceURL(loginURL: login).absoluteString == "http://127.0.0.1:3081/?token=XYZ#workspace=mail",
        "plain mail workspace URL mismatch"
    )
    check(
        base.webMailWorkspaceURL(loginURL: login, threadId: "thr_abc123").absoluteString == "http://127.0.0.1:3081/?token=XYZ#workspace=mail&thread=thr_abc123",
        "thread deep-link mail URL mismatch"
    )
    check(
        base.webMailWorkspaceURL(loginURL: login, threadId: "thr_a&b=c").absoluteString == "http://127.0.0.1:3081/?token=XYZ#workspace=mail&thread=thr_a%26b%3Dc",
        "mail thread ID special characters should be percent-encoded"
    )
    check(
        base.quickChatViewURL.absoluteString == "http://127.0.0.1:3081/?view=quick-chat",
        "quickChatViewURL mismatch"
    )
    check(
        base.webAgentsWorkspaceURL(loginURL: login).absoluteString == "http://127.0.0.1:3081/?token=XYZ#workspace=agents",
        "plain agents workspace URL mismatch"
    )
    check(
        base.webAgentsWorkspaceURL(loginURL: login, sessionKey: "dsh:local:library-quick-chat-1").absoluteString == "http://127.0.0.1:3081/?token=XYZ#workspace=agents&session=dsh%3Alocal%3Alibrary-quick-chat-1",
        "session deep-link agents URL mismatch"
    )
}

runTest("RecorderBridgeServer handles POST /mail/notify with token auth") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("quickclip-mail-bridge-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let bridgeFile = tempDir.appendingPathComponent("recorder-bridge.json")
    var capturedKind = ""
    var capturedUnread = -1
    var capturedSubject = ""

    let server = RecorderBridgeServer(
        bridgeFileURL: bridgeFile,
        handlers: RecorderBridgeServer.Handlers(
            onStatus: { ["state": "idle"] },
            onStart: { _, _, _ in ["state": "recording"] },
            onPause: { ["state": "paused"] },
            onResume: { ["state": "recording"] },
            onStop: { ["state": "idle"] },
            onMailNotify: { payload in
                capturedKind = payload["kind"] as? String ?? ""
                capturedUnread = payload["unreadCount"] as? Int ?? -1
                if let latest = payload["latest"] as? [String: Any] {
                    capturedSubject = latest["subject"] as? String ?? ""
                }
                return ["ok": true, "unreadCount": capturedUnread]
            }
        )
    )
    try server.start()
    defer { server.stop() }

    let info = try JSONDecoder().decode(RecorderBridgeInfo.self, from: Data(contentsOf: bridgeFile))
    let sema = DispatchSemaphore(value: 0)
    var respOk = false

    Task {
        let url = URL(string: "http://127.0.0.1:\(info.port)/mail/notify")!
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue(info.token, forHTTPHeaderField: "X-Recorder-Token")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: [
            "kind": "new_mail",
            "unreadCount": 4,
            "newCount": 1,
            "latest": [
                "threadId": "thr_99",
                "subject": "ICML 审稿通知",
                "fromName": "Chair",
            ],
        ])
        if let (d, resp) = try? await URLSession.shared.data(for: req),
           let http = resp as? HTTPURLResponse,
           http.statusCode == 200,
           let json = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
            respOk = (json["ok"] as? Bool) == true
        }
        sema.signal()
    }

    check(sema.wait(timeout: .now() + 5) == .success, "mail notify RPC timed out")
    check(respOk, "expected 200 ok response from /mail/notify")
    check(capturedKind == "new_mail", "expected kind == new_mail, got \(capturedKind)")
    check(capturedUnread == 4, "expected unreadCount == 4, got \(capturedUnread)")
    check(capturedSubject == "ICML 审稿通知", "expected subject mismatch, got \(capturedSubject)")
}

runTest("DockDropParser parses Antigravity @[path:L72-L86] links, file URLs, IDE URIs, and merges line ranges") {
    let sampleSwiftPath = "/Users/demo/Projects/Siling/apps/desktop-macos/Sources/SilingCore/ClipboardSnapshot.swift"
    let existingPaths: Set<String> = [
        sampleSwiftPath,
        "/Users/demo/Documents/My Paper.pdf",
        "/Users/demo/notes/demo.md",
    ]
    let exists: (String) -> Bool = { existingPaths.contains($0) }

    // 1. Exact Antigravity link format with line range
    let agLink = "@[\(sampleSwiftPath):L72-L86]"
    let agRes = DockDropParser.parse(fileURLs: [], text: agLink, homeDirectory: "/Users/demo", fileExists: exists)
    if case .files(let refs) = agRes {
        check(refs.count == 1, "expected 1 Antigravity file ref")
        check(refs[0].path == sampleSwiftPath, "path mismatch")
        check(refs[0].lineStart == 72 && refs[0].lineEnd == 86, "expected L72-L86, got \(String(describing: refs[0].lineStart))-\(String(describing: refs[0].lineEnd))")
        check(refs[0].shortLabel == "ClipboardSnapshot.swift (L72-L86)", "shortLabel mismatch: \(refs[0].shortLabel)")
        check(DockDropParser.previewSummary(for: agRes) == "松手剪藏：ClipboardSnapshot.swift (L72-L86)", "preview summary mismatch")
    } else {
        check(false, "expected .files for Antigravity link, got \(agRes)")
    }

    // 2. Merges line range from Antigravity text when pasteboard ALSO carries a bare fileURL
    let bareURL = URL(fileURLWithPath: sampleSwiftPath)
    let merged = DockDropParser.parse(fileURLs: [bareURL], text: agLink, homeDirectory: "/Users/demo", fileExists: exists)
    if case .files(let refs) = merged {
        check(refs.count == 1 && refs[0].lineStart == 72 && refs[0].lineEnd == 86, "merged fileURL must retain line range")
    } else {
        check(false, "expected merged .files")
    }

    // 3. Markdown file:// link with percent-encoded space & HTML link chip
    let mdLink = "[My Paper.pdf](file:///Users/demo/Documents/My%20Paper.pdf)"
    let mdRes = DockDropParser.parse(fileURLs: [], text: mdLink, homeDirectory: "/Users/demo", fileExists: exists)
    if case .files(let refs) = mdRes {
        check(refs.count == 1 && refs[0].path == "/Users/demo/Documents/My Paper.pdf", "Markdown file:// decode failed")
    } else {
        check(false, "expected .files for Markdown link")
    }

    let htmlChip = DockDropParser.parse(
        fileURLs: [],
        html: "<a href=\"file:///Users/demo/notes/demo.md#L10-L20\">demo.md</a>",
        text: "demo.md",
        homeDirectory: "/Users/demo",
        fileExists: exists
    )
    if case .files(let refs) = htmlChip {
        check(refs.count == 1 && refs[0].path == "/Users/demo/notes/demo.md" && refs[0].lineStart == 10 && refs[0].lineEnd == 20, "HTML link chip failed")
    } else {
        check(false, "expected .files for HTML link chip")
    }

    // 4. IDE URI + tilde path + multiple refs
    let multi = """
    antigravity://file/Users/demo/notes/demo.md:5-12
    ~/Documents/My\\ Paper.pdf
    """
    let multiRes = DockDropParser.parse(fileURLs: [], text: multi, homeDirectory: "/Users/demo", fileExists: exists)
    if case .files(let refs) = multiRes {
        check(refs.count == 2, "expected 2 refs, got \(refs.count)")
        check(refs[0].lineStart == 5 && refs[0].lineEnd == 12, "IDE URI line range mismatch")
        check(refs[1].path == "/Users/demo/Documents/My Paper.pdf", "tilde + shell unescape mismatch")
    } else {
        check(false, "expected .files for multi-line refs")
    }

    // 5. Ordinary prose mentioning a path must remain .text (never discard prose)
    let prose = "请参考 /Users/demo/notes/demo.md 里的第二章，对比实验结果后再决定。"
    let proseRes = DockDropParser.parse(fileURLs: [], text: prose, homeDirectory: "/Users/demo", fileExists: exists)
    if case .text(_, let txt, _) = proseRes {
        check(txt == prose, "prose should pass through intact")
    } else {
        check(false, "expected .text for prose, got \(proseRes)")
    }

    // 6. Non-existent explicit Antigravity reference surfaces .missingFiles
    let missing = DockDropParser.parse(fileURLs: [], text: "@[/Users/demo/does-not-exist.swift:L1-L5]", homeDirectory: "/Users/demo", fileExists: exists)
    if case .missingFiles(let paths) = missing {
        check(paths == ["/Users/demo/does-not-exist.swift"], "expected missing file path")
    } else {
        check(false, "expected .missingFiles, got \(missing)")
    }
}

runTest("CapturedClipPayload offline queue round-trips fileRefs safely") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("quickclip-fileref-queue-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let cfg = ClipperConfig(workspaceCheckout: tempDir.path, libraryRoot: tempDir.path, port: 3098)
    let client = DshClient(config: cfg)
    let ref = DroppedFileRef(path: "/tmp/demo.swift", lineStart: 72, lineEnd: 86, rawRef: "@[/tmp/demo.swift:L72-L86]")
    let payload = CapturedClipPayload(text: ref.shortLabel, appName: "悬浮窗拖入", fileRefs: [ref])
    try client.enqueueOffline(payload)
    let readBack = client.readOfflineQueue()
    check(readBack.count == 1, "expected 1 queued fileRef payload")
    check(readBack[0].fileRefs == [ref], "fileRefs round-trip mismatch")
}

runTest("DshClient.markMailThreadRead posts thread.markRead and decodes updated badge summary") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("quickclip-mail-markread-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let serverScript = """
    import { createServer } from 'node:http'
    const token = 'MAIL_TOK_99'
    const cookieVal = 'dsh_owner=MAIL_COOKIE_99'
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/' && url.searchParams.get('token') === token) {
        res.writeHead(303, { Location: './', 'Set-Cookie': cookieVal + '; Path=/; HttpOnly' })
        res.end()
        return
      }
      if (req.headers.cookie !== cookieVal) {
        res.writeHead(401)
        res.end('unauthorized')
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/mail.rpc') {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (body.op === 'thread.markRead' && body.threadId === 'thr_spam_1' && body.messageId === 'msg_spam_1') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            ok: true,
            updated: 1,
            remotePending: true,
            badge: {
              inboxUnread: 1,
              unreadTotal: 1,
              latestUnread: {
                messageId: 'msg_next_2',
                threadId: 'thr_next_2',
                accountId: 'acc_1',
                accountName: 'Gmail',
                accountEmail: 'me@gmail.com',
                accountColor: '#2563eb',
                subject: '下一封未读邮件',
                fromName: 'Alice',
                fromAddress: 'alice@example.com',
                snippet: '这是第二封未读邮件的简介预览',
                sentAt: 1765180000000
              },
              focusSeq: 0,
              focusThreadId: ''
            }
          }))
          return
        }
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'unexpected mail rpc payload' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    server.listen(0, '127.0.0.1', () => {
      console.log('PORT:' + server.address().port)
    })
    """
    let scriptURL = tempDir.appendingPathComponent("mock-mail-rpc.mjs")
    try serverScript.write(to: scriptURL, atomically: true, encoding: .utf8)

    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    proc.arguments = ["node", scriptURL.path]
    let outPipe = Pipe()
    proc.standardOutput = outPipe
    proc.standardError = Pipe()
    try proc.run()
    defer {
        if proc.isRunning { proc.terminate() }
    }

    var port = 0
    let deadline = Date().addingTimeInterval(5)
    var buf = Data()
    while Date() < deadline {
        let chunk = outPipe.fileHandleForReading.availableData
        if !chunk.isEmpty {
            buf.append(chunk)
            if let text = String(data: buf, encoding: .utf8),
               let range = text.range(of: "PORT:") {
                let tail = text[range.upperBound...].split(separator: "\n").first ?? ""
                if let p = Int(tail.trimmingCharacters(in: .whitespacesAndNewlines)) {
                    port = p
                    break
                }
            }
        }
    }
    check(port > 0, "mock mail rpc server failed to start")

    let cfg = ClipperConfig(workspaceCheckout: tempDir.path, libraryRoot: tempDir.path, port: port, autoStartWorkspace: false)
    try FileManager.default.createDirectory(at: cfg.runtimeDirectory, withIntermediateDirectories: true)
    try "dsh web: http://127.0.0.1:\(port)/?token=MAIL_TOK_99\n".write(to: cfg.webLogURL, atomically: true, encoding: .utf8)
    let client = DshClient(config: cfg)

    let sema = DispatchSemaphore(value: 0)
    var markRes: MailMarkReadResponse?
    var markErr: Error?
    Task {
        do {
            markRes = try await client.markMailThreadRead(threadId: "thr_spam_1", messageId: "msg_spam_1")
        } catch {
            markErr = error
        }
        sema.signal()
    }
    check(sema.wait(timeout: .now() + 6) == .success, "markMailThreadRead timed out")
    check(markErr == nil, "markMailThreadRead failed: \(String(describing: markErr))")
    check(markRes?.ok == true && markRes?.updated == 1 && markRes?.remotePending == true, "unexpected markRead response")
    check(markRes?.badge.inboxUnread == 1, "expected 1 remaining unread")
    check(markRes?.badge.latestUnread?.threadId == "thr_next_2", "expected next unread thread thr_next_2")
    check(markRes?.badge.latestUnread?.snippet == "这是第二封未读邮件的简介预览", "expected next unread snippet")
    check(markRes?.badge.latestUnread?.displaySender == "Alice", "displaySender mismatch")
}

runTest("PetCatalog discovers bundled 乐正绫 Codex V2 pet, decodes 1536x2288 WebP via ImageIO, and blocks path traversal") {
    let thisFile = URL(fileURLWithPath: #filePath)
    let macClipperDir = thisFile
        .deletingLastPathComponent()
        .deletingLastPathComponent()
        .deletingLastPathComponent()
    let bundledPetsDir = macClipperDir.appendingPathComponent("Resources/pets", isDirectory: true)

    let catalog = PetCatalog.discoverPets(searchRoots: [(bundledPetsDir, .bundled)])
    check(!catalog.isEmpty, "expected bundled pets catalog to be non-empty")
    let ling = PetCatalog.resolvePet(id: "yuezheng-ling", in: catalog)
    check(ling != nil, "expected bundled yuezheng-ling pet")
    check(ling?.displayName == "乐正绫", "unexpected displayName: \(ling?.displayName ?? "")")
    check(ling?.spriteVersionNumber == 2, "expected Codex V2 spriteVersionNumber == 2")
    check(ling?.supportsLookDirections == true, "expected V2 look directions support")

    if let sheetURL = ling?.spritesheetURL {
        let src = CGImageSourceCreateWithURL(sheetURL as CFURL, nil)
        let cgImage = src.flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) }
        check(cgImage != nil, "ImageIO failed to decode bundled spritesheet.webp")
        check(cgImage?.width == 1536 && cgImage?.height == 2288, "expected 1536x2288 atlas, got \(cgImage?.width ?? 0)x\(cgImage?.height ?? 0)")
        let rows = PetSpriteGrid.rowCount(for: 2, imageHeight: cgImage?.height ?? 0, imageWidth: cgImage?.width ?? 0)
        check(rows == 11, "expected 11 rows for V2 atlas")
        let lookCell = PetSpriteGrid.cropRect(row: 10, column: 7, imageWidth: 1536, imageHeight: 2288, totalRows: 11)
        check(lookCell == CGRect(x: 7 * 192, y: 10 * 208, width: 192, height: 208), "unexpected look cell crop rect: \(lookCell)")
    }

    // Extra actions companion atlas (sing-dance, play-guitar, edge-cling-right, edge-cling-left, write-song, write-letter)
    check(ling?.supportsEdgeDock == true, "expected bundled 乐正绫 to support edge docking")
    check(ling?.extraActions.count == 6, "expected 6 extra actions, got \(ling?.extraActions.count ?? 0)")
    check(ling?.interactiveExtraActions.map(\.id) == ["sing-dance", "play-guitar", "write-song", "write-letter"], "unexpected interactive extra actions")
    check(ling?.dockAction(for: .right)?.id == "edge-cling-right", "missing edge-cling-right dock action")
    check(ling?.dockAction(for: .left)?.id == "edge-cling-left", "missing edge-cling-left dock action")
    if let extraURL = ling?.extraSpritesheetURL {
        let extraSrc = CGImageSourceCreateWithURL(extraURL as CFURL, nil)
        let extraCG = extraSrc.flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) }
        check(extraCG != nil, "ImageIO failed to decode bundled extra-actions.webp")
        check(extraCG?.width == 1536 && extraCG?.height == 1248, "expected 1536x1248 extra atlas, got \(extraCG?.width ?? 0)x\(extraCG?.height ?? 0)")
        let extraRows = PetSpriteGrid.extraRowCount(imageHeight: extraCG?.height ?? 0, imageWidth: extraCG?.width ?? 0, declaredActions: ling?.extraActions ?? [])
        check(extraRows == 6, "expected 6 rows for extra atlas, got \(extraRows)")
    } else {
        check(false, "expected bundled extraSpritesheetURL")
    }

    // Path traversal inside pet.json (main or extra spritesheet) must be rejected
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("quickclip-pet-traversal-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir.appendingPathComponent("evil-pet"), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: tempDir.appendingPathComponent("evil-extra-pet"), withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }
    try "outside".write(to: tempDir.appendingPathComponent("secret.png"), atomically: true, encoding: .utf8)
    let evilManifest = """
    {"id":"evil","displayName":"Evil","spriteVersionNumber":2,"spritesheetPath":"../secret.png"}
    """
    try evilManifest.write(to: tempDir.appendingPathComponent("evil-pet/pet.json"), atomically: true, encoding: .utf8)
    try "ok".write(to: tempDir.appendingPathComponent("evil-extra-pet/spritesheet.webp"), atomically: true, encoding: .utf8)
    let evilExtraManifest = """
    {"id":"evil-extra","displayName":"Evil Extra","spriteVersionNumber":2,"spritesheetPath":"spritesheet.webp","extraSpritesheetPath":"../secret.png"}
    """
    try evilExtraManifest.write(to: tempDir.appendingPathComponent("evil-extra-pet/pet.json"), atomically: true, encoding: .utf8)
    let evilCatalog = PetCatalog.discoverPets(searchRoots: [(tempDir, .userLibrary)])
    check(evilCatalog.isEmpty, "path traversal spritesheet or extraSpritesheet must be rejected")
}

runTest("PetEdgeSnapCalculator handles left/right snap hysteresis, multi-monitor boundaries, and flush docked origin") {
    let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
    // Standing 96pt sprite has ~17.3pt transparent margin on each side.
    // 25pt away from visible right edge -> should NOT snap (tight intentional radius).
    let petCasualNearRight = CGRect(x: 1336, y: 300, width: 96, height: 104) // visibleMaxX = 1414.7, dist = 25.3
    check(
        PetEdgeSnapCalculator.detectEdgeSnap(petRect: petCasualNearRight, visibleFrame: screen, currentEdge: .none) == .none,
        "casually parking near right edge must NOT prematurely snap"
    )
    // Pushed right up to the screen edge (visibleMaxX = 1435, dist = 5 <= 10) -> snaps right
    let petAtRightEdge = CGRect(x: 1356, y: 300, width: 96, height: 104)
    check(
        PetEdgeSnapCalculator.detectEdgeSnap(petRect: petAtRightEdge, visibleFrame: screen, currentEdge: .none) == .right,
        "pushing visible silhouette onto right edge should snap right"
    )
    // Pushed right up to left screen edge (visibleMinX = 5, dist = 5 <= 10) -> snaps left
    let petAtLeftEdge = CGRect(x: -12, y: 300, width: 96, height: 104)
    check(
        PetEdgeSnapCalculator.detectEdgeSnap(petRect: petAtLeftEdge, visibleFrame: screen, currentEdge: .none) == .left,
        "pushing visible silhouette onto left edge should snap left"
    )
    // Tight hysteresis keeps docked right at distRight = 10 (<= 14), unsnaps cleanly at 20 (> 14)
    let petHoldRight = CGRect(x: 1334, y: 300, width: 96, height: 104) // docked maxX = 1430, distRight = 10
    check(
        PetEdgeSnapCalculator.detectEdgeSnap(petRect: petHoldRight, visibleFrame: screen, currentEdge: .right) == .right,
        "small vertical-slide jitter should keep right dock at 10pt"
    )
    let petUnsnapRight = CGRect(x: 1324, y: 300, width: 96, height: 104) // docked maxX = 1420, distRight = 20 > 14
    check(
        PetEdgeSnapCalculator.detectEdgeSnap(petRect: petUnsnapRight, visibleFrame: screen, currentEdge: .right) == .none,
        "pulling 20pt away from edge should cleanly undock"
    )

    // Multi-monitor shared boundary check
    let secondScreenRight = CGRect(x: 1440, y: 0, width: 1440, height: 900)
    check(
        PetEdgeSnapCalculator.hasAdjacentScreen(to: .right, of: screen, allScreenFrames: [screen, secondScreenRight]) == true,
        "shared right border with second display should be detected"
    )
    check(
        PetEdgeSnapCalculator.hasAdjacentScreen(to: .left, of: screen, allScreenFrames: [screen, secondScreenRight]) == false,
        "outer left edge has no adjacent screen"
    )

    // Flush docked panel origin places sprite cell right edge at visibleFrame.maxX when no overlay is open
    let panelFrame = CGRect(x: 1200, y: 300, width: 136, height: 128)
    let petInWin = CGRect(x: 20, y: 14, width: 96, height: 104) // maxX = 116
    let flushRight = PetEdgeSnapCalculator.dockedPanelOrigin(
        panelFrame: panelFrame,
        petRectInWindow: petInWin,
        visibleFrame: screen,
        edge: .right,
        hasInteractiveOverlay: false
    )
    check(abs((flushRight.x + petInWin.maxX) - screen.maxX) < 0.01, "flush right dock must align pet sprite right edge to screen maxX")

    let overlayRight = PetEdgeSnapCalculator.dockedPanelOrigin(
        panelFrame: panelFrame,
        petRectInWindow: petInWin,
        visibleFrame: screen,
        edge: .right,
        hasInteractiveOverlay: true
    )
    check(overlayRight.x + panelFrame.width <= screen.maxX - 3.5, "interactive overlay while docked must remain on-screen")
}

runTest("PetBubbleLayoutCalculator auto-places speech bubble around pet without pushing off edges and points tail at character") {
    check(PetBubbleLayoutCalculator.defaultHoverLingerSeconds == 2.0, "hover linger duration must be 2.0 seconds")

    let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
    let bubbleBody = CGSize(width: 240, height: 38)

    // 1. Open desktop center -> prefers .top speech bubble with downward .bottom tail centered on pet
    let petCenter = CGRect(x: 680, y: 300, width: 96, height: 104)
    let topLayout = PetBubbleLayoutCalculator.computeLayout(
        petRect: petCenter,
        bubbleBodySize: bubbleBody,
        visibleFrame: screen,
        dockedEdge: .none
    )
    check(topLayout.placement == .top && topLayout.tailEdge == .bottom, "center desktop pet should place bubble on .top, got \(topLayout.placement)")
    check(topLayout.frame.minY > petCenter.maxY, "top bubble must sit cleanly above pet")
    check(abs((topLayout.frame.minX + topLayout.tailOffsetFromLeading) - petCenter.midX) <= 1.5, "tail must point at pet midX")

    // 2. Near top edge of screen -> flips to .bottom with upward .top tail
    let petTop = CGRect(x: 680, y: 780, width: 96, height: 104)
    let bottomLayout = PetBubbleLayoutCalculator.computeLayout(
        petRect: petTop,
        bubbleBodySize: bubbleBody,
        visibleFrame: screen,
        dockedEdge: .none
    )
    check(bottomLayout.placement == .bottom && bottomLayout.tailEdge == .top, "pet near top edge should flip bubble to .bottom, got \(bottomLayout.placement)")
    check(bottomLayout.frame.maxY < petTop.minY, "bottom bubble must sit cleanly below pet")

    // 3. Docked flush to right screen edge -> floats to .left with .right tail pointing at peeking head
    let petRightDocked = CGRect(x: 1344, y: 400, width: 96, height: 104)
    let leftLayout = PetBubbleLayoutCalculator.computeLayout(
        petRect: petRightDocked,
        bubbleBodySize: bubbleBody,
        visibleFrame: screen,
        dockedEdge: .right
    )
    check(leftLayout.placement == .left && leftLayout.tailEdge == .right, "right-docked pet must place bubble to .left, got \(leftLayout.placement)")
    check(leftLayout.frame.maxX <= petRightDocked.minX + petRightDocked.width * 0.44, "left bubble must not cover right-docked peeking sprite")
    check(leftLayout.frame.minX >= screen.minX + 8.0, "left bubble must stay on screen")

    // 4. Docked flush to left screen edge -> floats to .right with .left tail pointing at peeking head
    let petLeftDocked = CGRect(x: 0, y: 400, width: 96, height: 104)
    let rightLayout = PetBubbleLayoutCalculator.computeLayout(
        petRect: petLeftDocked,
        bubbleBodySize: bubbleBody,
        visibleFrame: screen,
        dockedEdge: .left
    )
    check(rightLayout.placement == .right && rightLayout.tailEdge == .left, "left-docked pet must place bubble to .right, got \(rightLayout.placement)")
    check(rightLayout.frame.minX >= petLeftDocked.minX + petLeftDocked.width * 0.56, "right bubble must not cover left-docked peeking sprite")
    check(rightLayout.frame.maxX <= screen.maxX - 8.0, "right bubble must stay on screen")

    // 5. Standing near right edge (not docked, wide bubble) -> stays on screen without clipping
    let petNearCorner = CGRect(x: 1300, y: 120, width: 96, height: 104)
    let cornerLayout = PetBubbleLayoutCalculator.computeLayout(
        petRect: petNearCorner,
        bubbleBodySize: CGSize(width: 420, height: 42),
        visibleFrame: screen,
        dockedEdge: .none
    )
    check(cornerLayout.frame.maxX <= screen.maxX - 8.0 && cornerLayout.frame.minX >= screen.minX + 8.0, "wide bubble near corner must stay strictly inside screen bounds")
}

runTest("PetStateController runs extra actions and edge-cling loops with proper priority and gaze suppression") {
    let guitar = PetExtraAction(id: "play-guitar", label: "弹吉他", statusText: "🎸 释天电吉他 Solo！", row: 1, frameDurations: [0.15, 0.15], defaultCycles: 2)
    let clingRight = PetExtraAction(id: "edge-cling-right", label: "吸附右边缘", row: 2, frameDurations: [0.3, 0.2], dockEdge: .right, hideShadow: true, idleEligible: false)

    var ctrl = PetStateController()
    ctrl.availableExtraActions = [guitar, clingRight]
    var t: TimeInterval = 200.0

    // 1. Docked to right edge plays edge-cling-right from .extra atlas, hides shadow, suppresses cursor gaze
    ctrl.dockedEdge = .right
    ctrl.lookDirectionIndex = 4
    let fDock = ctrl.step(dt: 0.05, now: t, supportsLookDirections: true)
    check(fDock.atlasSlot == .extra && fDock.row == 2 && fDock.column == 0, "expected edge-cling-right row 2 col 0")
    check(fDock.hideShadow && fDock.dockedEdge == .right && !fDock.isLooking, "edge cling must hide shadow and suppress cursor gaze")

    // 2. Triggering play-guitar overrides edge cling temporarily with .extra row 1 and status text, then returns to edge cling
    ctrl.triggerExtraAction(guitar, cycles: 1, now: t)
    let fGuitar = ctrl.step(dt: 0.05, now: t, supportsLookDirections: true)
    check(fGuitar.atlasSlot == .extra && fGuitar.row == 1 && fGuitar.extraActionId == "play-guitar", "expected play-guitar frame")
    check(fGuitar.statusText == "🎸 释天电吉他 Solo！" && !fGuitar.hideShadow, "play-guitar status/shadow mismatch")
    t += 0.40
    let fBackToDock = ctrl.step(dt: 0.40, now: t, supportsLookDirections: true)
    check(fBackToDock.atlasSlot == .extra && fBackToDock.extraActionId == "edge-cling-right", "should settle back to edge cling after one-shot finishes")

    // 3. Running/reviewing agent while docked preserves edge-cling pose AND surfaces live status text/tone
    ctrl.updateAgentActivity(PetAgentActivity(state: "running", runningCount: 1, label: "工作中…"), now: t)
    let fAgent = ctrl.step(dt: 0.05, now: t, supportsLookDirections: true)
    check(fAgent.atlasSlot == .extra && fAgent.dockedEdge == .right && fAgent.hideShadow, "edge cling must remain active even while agent is running")
    check(fAgent.statusText == "工作中…" && fAgent.statusTone == .running, "live agent status bubble must still surface while edge-docked")
    ctrl.updateAgentActivity(PetAgentActivity(state: "review", label: "已完成 · 待查看", updatedAtMs: 2), now: t)
    let fReviewDocked = ctrl.step(dt: 0.05, now: t, supportsLookDirections: true)
    check(fReviewDocked.atlasSlot == .extra && fReviewDocked.dockedEdge == .right, "agent review transition while docked must not un-cling with jump")
    check(fReviewDocked.statusText == "已完成 · 待查看" && fReviewDocked.statusTone == .review, "review status bubble should still appear while docked")
    ctrl.updateAgentActivity(.idle, now: t)
    let fRestored = ctrl.step(dt: 0.05, now: t, supportsLookDirections: true)
    check(fRestored.atlasSlot == .extra && fRestored.dockedEdge == .right && fRestored.statusText.isEmpty, "clearing agent keeps edge cling with clean bubble")
}

runTest("PetLookCalculator computes exact Codex V2 16-direction clockwise sectors with deadzone and hysteresis") {
    let center = CGPoint(x: 500, y: 500)

    // Deadzone returns nil -> falls back to idle
    check(PetLookCalculator.directionIndex(fromHeadCenter: center, toCursor: CGPoint(x: 510, y: 510)) == nil, "inside deadzone must return nil")

    // Exact 4 cardinals in macOS bottom-up screen coordinates (+Y is up / 12 o'clock)
    let up = PetLookCalculator.directionIndex(fromHeadCenter: center, toCursor: CGPoint(x: 500, y: 650))
    check(up == 0, "up (12 o'clock) must be 0, got \(String(describing: up))")
    check(PetLookCalculator.atlasCell(forDirectionIndex: 0) == (9, 0), "000° must map to row 9 col 0")

    let right = PetLookCalculator.directionIndex(fromHeadCenter: center, toCursor: CGPoint(x: 680, y: 500))
    check(right == 4, "right (3 o'clock) must be 4, got \(String(describing: right))")
    check(PetLookCalculator.atlasCell(forDirectionIndex: 4) == (9, 4), "090° must map to row 9 col 4")

    let down = PetLookCalculator.directionIndex(fromHeadCenter: center, toCursor: CGPoint(x: 500, y: 320))
    check(down == 8, "down (6 o'clock) must be 8, got \(String(describing: down))")
    check(PetLookCalculator.atlasCell(forDirectionIndex: 8) == (10, 0), "180° must map to row 10 col 0")

    let left = PetLookCalculator.directionIndex(fromHeadCenter: center, toCursor: CGPoint(x: 310, y: 500))
    check(left == 12, "left (9 o'clock) must be 12, got \(String(describing: left))")
    check(PetLookCalculator.atlasCell(forDirectionIndex: 12) == (10, 4), "270° must map to row 10 col 4")

    let upRight = PetLookCalculator.directionIndex(fromHeadCenter: center, toCursor: CGPoint(x: 600, y: 600))
    check(upRight == 2, "45° up-right must be 2, got \(String(describing: upRight))")

    let upLeft = PetLookCalculator.directionIndex(fromHeadCenter: center, toCursor: CGPoint(x: 400, y: 600))
    check(upLeft == 14, "315° up-left must be 14, got \(String(describing: upLeft))")

    // Hysteresis keeps previous sector when just across the 11.25° boundary (at ~13° from 0°)
    let slightlyRightOfBoundary = CGPoint(x: 500 + sin(13.0 * .pi / 180.0) * 150, y: 500 + cos(13.0 * .pi / 180.0) * 150)
    let sticky = PetLookCalculator.directionIndex(
        fromHeadCenter: center,
        toCursor: slightlyRightOfBoundary,
        previousIndex: 0,
        hysteresisDegrees: 4.5
    )
    check(sticky == 0, "hysteresis should hold sector 0 at 13°, got \(String(describing: sticky))")
}

runTest("PetStateController enforces Codex priority hierarchy, timings, gaze fallback, and drag locomotion") {
    var ctrl = PetStateController()
    var t: TimeInterval = 100.0

    // 1. Idle with V2 cursor gaze overrides idle frame with look cell
    ctrl.lookDirectionIndex = 4
    let fLook = ctrl.step(dt: 0.05, now: t, supportsLookDirections: true)
    check(fLook.isLooking && fLook.row == 9 && fLook.column == 4, "expected V2 look frame row 9 col 4")

    // 2. Agent running overrides cursor gaze with row 7 (running)
    ctrl.updateAgentActivity(PetAgentActivity(state: "running", runningCount: 1, label: "Codex 工作中…"), now: t)
    let fRun = ctrl.step(dt: 0.05, now: t, supportsLookDirections: true)
    check(!fRun.isLooking && fRun.state == .running && fRun.row == 7, "running must override cursor gaze")
    check(fRun.statusText == "Codex 工作中…" && fRun.statusTone == .running, "running status bubble mismatch")

    // 3. Waiting approval overrides running with row 6 (waiting)
    ctrl.updateAgentActivity(PetAgentActivity(state: "waiting", waitingCount: 1, label: "Codex 待审批"), now: t)
    let fWait = ctrl.step(dt: 0.05, now: t, supportsLookDirections: true)
    check(fWait.state == .waiting && fWait.row == 6 && fWait.statusTone == .waiting, "waiting must override running")

    // 4. Dragging horizontally overrides everything with running-left / running-right
    ctrl.isDragging = true
    ctrl.dragHorizontalVelocity = -120
    let fDragL = ctrl.step(dt: 0.05, now: t, supportsLookDirections: true)
    check(fDragL.state == .runningLeft && fDragL.row == 2, "drag left must use row 2 running-left")
    ctrl.dragHorizontalVelocity = 120
    let fDragR = ctrl.step(dt: 0.05, now: t, supportsLookDirections: true)
    check(fDragR.state == .runningRight && fDragR.row == 1, "drag right must use row 1 running-right")
    ctrl.isDragging = false
    ctrl.dragHorizontalVelocity = 0

    // 5. One-shot jumping plays through its 5 frames with peak lift on col 2 then returns to underlying state
    ctrl.updateAgentActivity(.idle, now: t)
    ctrl.lookDirectionIndex = nil
    ctrl.triggerReaction(.jumping, cycles: 1, now: t)
    let j0 = ctrl.step(dt: 0.0, now: t, supportsLookDirections: true)
    check(j0.state == .jumping && j0.column == 0 && j0.jumpLiftProgress == 0, "jump start frame mismatch")
    t += 0.30
    let jPeak = ctrl.step(dt: 0.30, now: t, supportsLookDirections: true)
    check(jPeak.state == .jumping && jPeak.column == 2 && jPeak.jumpLiftProgress == 1.0, "jump peak frame mismatch: col=\(jPeak.column)")
    t += 0.70
    let jDone = ctrl.step(dt: 0.70, now: t, supportsLookDirections: true)
    check(jDone.state == .idle, "one-shot jumping must settle back to idle after cycle finishes, got \(jDone.state)")
}

runTest("ClipperConfig persists pet preferences and RecorderBridgeServer routes POST /agent/status with auth") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("quickclip-pet-bridge-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    // Legacy config without pet keys decodes safely with petEnabled=true, petId=yuezheng-ling
    let legacyJSON = """
    {"workspaceCheckout":"\(tempDir.path)","libraryRoot":"\(tempDir.path)","port":3081}
    """
    let cfgURL = tempDir.appendingPathComponent("legacy.json")
    try legacyJSON.write(to: cfgURL, atomically: true, encoding: .utf8)
    let decodedLegacy = ClipperConfig.loadSavedConfig(from: cfgURL)
    check(decodedLegacy?.petEnabled == true, "legacy config should default petEnabled=true")
    check(decodedLegacy?.petId == "yuezheng-ling", "legacy config should default petId=yuezheng-ling")
    check(decodedLegacy?.petSize == "medium", "legacy config should default petSize=medium")
    check(decodedLegacy?.petFollowCursor == true, "legacy config should default petFollowCursor=true")
    check(decodedLegacy?.petRoamEnabled == false, "legacy config should default petRoamEnabled=false")
    check(decodedLegacy?.petEdgeSnapEnabled == true, "legacy config should default petEdgeSnapEnabled=true")
    check(decodedLegacy?.petIdleActionsEnabled == true, "legacy config should default petIdleActionsEnabled=true")

    var receivedState = ""
    var receivedLabel = ""
    let bridgeFile = tempDir.appendingPathComponent("bridge.json")
    let server = RecorderBridgeServer(
        bridgeFileURL: bridgeFile,
        handlers: RecorderBridgeServer.Handlers(
            onStatus: { ["state": "idle"] },
            onStart: { _, _, _ in [:] },
            onPause: { [:] },
            onResume: { [:] },
            onStop: { [:] },
            onAgentStatus: { payload in
                let act = PetAgentActivity.fromDictionary(payload)
                receivedState = act.state
                receivedLabel = act.label
                return ["ok": true, "state": act.state]
            }
        )
    )
    try server.start()
    defer { server.stop() }

    let infoData = try Data(contentsOf: bridgeFile)
    let info = try JSONDecoder().decode(RecorderBridgeInfo.self, from: infoData)

    var req = URLRequest(url: URL(string: "http://127.0.0.1:\(info.port)/agent/status")!)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.setValue(info.token, forHTTPHeaderField: "X-Recorder-Token")
    req.httpBody = try JSONSerialization.data(withJSONObject: [
        "state": "waiting",
        "waitingCount": 1,
        "providerId": "codex",
        "label": "Codex 待审批",
        "sessionKey": "codex:local:sess-1",
    ])
    let sema = DispatchSemaphore(value: 0)
    var statusCode = 0
    URLSession.shared.dataTask(with: req) { _, resp, _ in
        statusCode = (resp as? HTTPURLResponse)?.statusCode ?? 0
        sema.signal()
    }.resume()
    check(sema.wait(timeout: .now() + 3) == .success, "POST /agent/status timed out")
    check(statusCode == 200, "expected 200 from /agent/status, got \(statusCode)")
    check(receivedState == "waiting" && receivedLabel == "Codex 待审批", "agent status payload mismatch")
}

runTest("detectPaths supports Plan B Monorepo with separated Data/ directory without treating it as a worktree") {
    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("siling-planb-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tmp) }

    let repo = tmp.appendingPathComponent("Siling")
    let dataDir = repo.appendingPathComponent("Data")
    try FileManager.default.createDirectory(at: repo.appendingPathComponent(".git"), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: repo.appendingPathComponent("apps/workspace"), withIntermediateDirectories: true)
    try "#!/usr/bin/env python3\n".write(to: repo.appendingPathComponent("apps/workspace/launch.py"), atomically: true, encoding: .utf8)
    try FileManager.default.createDirectory(at: repo.appendingPathComponent("services/library-api/backend"), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: dataDir.appendingPathComponent("data/runtime"), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: dataDir.appendingPathComponent("papers"), withIntermediateDirectories: true)

    let detected = ClipperConfig.detectPaths(from: repo.appendingPathComponent("apps/desktop-macos/build").path, bundleInfo: [:])
    check(detected.checkout == repo.standardizedFileURL.path, "expected checkout \(repo.path), got \(detected.checkout)")
    check(detected.library == dataDir.standardizedFileURL.path, "expected library \(dataDir.path), got \(detected.library)")

    let cfg = ClipperConfig(workspaceCheckout: detected.checkout, libraryRoot: detected.library, port: 3081)
    check(!cfg.isLinkedWorktree, "separated Data/ in main checkout must NOT be treated as a linked worktree")
    check(cfg.launchScriptURL.path == repo.appendingPathComponent("apps/workspace/launch.py").standardizedFileURL.path, "expected apps/workspace/launch.py")
    check(cfg.runtimeDirectory.path == dataDir.appendingPathComponent("data/runtime/dsh-siling").standardizedFileURL.path, "runtimeDirectory should live under SILING_HOME/data/runtime/dsh-siling")
}

print("Swift SilingCore tests: \(passed) passed, \(failed) failed")
exit(failed == 0 ? 0 : 1)
