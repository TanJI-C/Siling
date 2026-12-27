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

    // Extra actions companion atlas (sing-dance, play-guitar, edge-cling-right, edge-cling-left, write-song, write-letter, rest-reminder, rest-reminder-tsundere)
    check(ling?.supportsEdgeDock == true, "expected bundled 乐正绫 to support edge docking")
    check(ling?.extraActions.count == 8, "expected 8 extra actions, got \(ling?.extraActions.count ?? 0)")
    check(ling?.interactiveExtraActions.map(\.id) == ["sing-dance", "play-guitar", "write-song", "write-letter", "rest-reminder", "rest-reminder-tsundere"], "unexpected interactive extra actions")
    check(ling?.idleEligibleExtraActions.map(\.id) == ["sing-dance", "play-guitar", "write-song", "write-letter"], "rest reminders must not trigger as random idle actions")
    let restAction = ling?.extraAction(id: PetRestReminderScheduler.defaultActionId)
    check(restAction != nil && restAction?.row == 6 && restAction?.frameCount == 6 && restAction?.idleEligible == false, "invalid rest-reminder extra action definition")
    let tsundereAction = ling?.extraAction(id: PetRestReminderScheduler.tsundereActionId)
    check(tsundereAction != nil && tsundereAction?.row == 7 && tsundereAction?.frameCount == 6 && tsundereAction?.idleEligible == false, "invalid rest-reminder-tsundere extra action definition")
    check(ling?.dockAction(for: .right)?.id == "edge-cling-right", "missing edge-cling-right dock action")
    check(ling?.dockAction(for: .left)?.id == "edge-cling-left", "missing edge-cling-left dock action")
    if let extraURL = ling?.extraSpritesheetURL {
        let extraSrc = CGImageSourceCreateWithURL(extraURL as CFURL, nil)
        let extraCG = extraSrc.flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) }
        check(extraCG != nil, "ImageIO failed to decode bundled extra-actions.webp")
        check(extraCG?.width == 1536 && extraCG?.height == 1664, "expected 1536x1664 extra atlas, got \(extraCG?.width ?? 0)x\(extraCG?.height ?? 0)")
        let extraRows = PetSpriteGrid.extraRowCount(imageHeight: extraCG?.height ?? 0, imageWidth: extraCG?.width ?? 0, declaredActions: ling?.extraActions ?? [])
        check(extraRows == 8, "expected 8 rows for extra atlas, got \(extraRows)")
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

runTest("PetRestReminderScheduler handles intervals, polite deferral, break inactivity reset, snooze, and reconfig") {
    var sched = PetRestReminderScheduler(enabled: true, intervalMinutes: 30, inactivityResetSeconds: 300)
    // First evaluation arms the timer without firing immediately
    check(sched.evaluate(now: 1000, userIdleSeconds: 5, canTriggerNow: true) == false, "must not fire on initial arm")
    check(sched.remainingSeconds(now: 1000) == 1800, "expected 1800s remaining right after arm")

    // Re-applying identical settings preserves countdown
    sched.configure(enabled: true, intervalMinutes: 30, now: 1600)
    check(sched.remainingSeconds(now: 1600) == 1200, "identical configure must not reset remaining timer")

    // At due time while busy (recording/dragging), defer politely instead of firing
    check(sched.evaluate(now: 2800, userIdleSeconds: 2, canTriggerNow: false) == false, "must defer when busy")
    check(sched.isDeferred == true, "expected isDeferred=true")
    check(sched.remainingSeconds(now: 2805) == 0, "expected 0s remaining while deferred")

    // Once free, fire exactly once and advance nextReminderAt by full interval
    check(sched.evaluate(now: 2810, userIdleSeconds: 2, canTriggerNow: true) == true, "must fire once free after defer")
    check(sched.isDeferred == false, "deferred flag should clear after fire")
    check(sched.reminderCount == 1, "expected reminderCount == 1")
    check(sched.remainingSeconds(now: 2810) == 1800, "next reminder should be scheduled 30 min after trigger")
    check(sched.evaluate(now: 2811, userIdleSeconds: 2, canTriggerNow: true) == false, "must not double-fire")

    // Long user absence (>= 300s) resets work session cleanly so user isn't nagged right on return
    check(sched.evaluate(now: 4500, userIdleSeconds: 320, canTriggerNow: true) == false, "must not fire while user is away")
    check(sched.evaluate(now: 4520, userIdleSeconds: 1, canTriggerNow: true) == false, "must reset freshly on user return")
    check(sched.remainingSeconds(now: 4520) == 1800, "expected fresh 1800s interval after genuine break")

    // Snooze schedules a 5-minute reminder; changing interval resets cleanly; disabling clears timer
    sched.snooze(minutes: 5, now: 4600)
    check(sched.remainingSeconds(now: 4600) == 300, "expected 300s snooze")
    check(sched.evaluate(now: 4900, userIdleSeconds: 3, canTriggerNow: true) == true, "snooze should fire at +300s")

    sched.configure(enabled: true, intervalMinutes: 1, now: 5000)
    // Short 1-min test interval fires even if mouse didn't move for 60s (< 300s inactivity reset)
    check(sched.evaluate(now: 5060, userIdleSeconds: 60, canTriggerNow: true) == true, "short 1-min interval must fire at 60s")

    sched.configure(enabled: false, intervalMinutes: 45, now: 5100)
    check(sched.remainingSeconds(now: 5100) == nil, "disabled scheduler must report nil remaining")
    check(sched.evaluate(now: 99999, userIdleSeconds: 0, canTriggerNow: true) == false, "disabled scheduler must never fire")

    let msg = PetRestReminderScheduler.reminderMessage(intervalMinutes: 45, style: .gentle, sequence: 0)
    check(msg.contains("45"), "gentle reminder message should include configured interval minutes: \(msg)")
    let tsunMsg = PetRestReminderScheduler.reminderMessage(intervalMinutes: 25, style: .tsundere, sequence: 0)
    check(tsunMsg.contains("25") && tsunMsg != msg, "tsundere reminder message should include interval minutes and distinct copy: \(tsunMsg)")
    check(PetRestReminderStyle.random.resolvedConcrete(sequence: 0) == .tsundere, "random style sequence 0 should start with tsundere")
    check(PetRestReminderStyle.random.resolvedConcrete(sequence: 1) == .gentle, "random style sequence 1 should alternate to gentle")
    check(PetRestReminderStyle.tsundere.extraActionId == PetRestReminderScheduler.tsundereActionId, "tsundere action id mismatch")
    check(PetRestReminderStyle.tsundere.statusTone == .restTsundere && PetStatusTone.restTsundere.isRestReminder, "tsundere tone mismatch")
    check(PetRestReminderScheduler.formatCountdown(seconds: 65) == "01:05", "countdown MM:SS formatting failed")
    check(PetRestReminderScheduler.formatCountdown(seconds: 3661) == "1:01:01", "countdown H:MM:SS formatting failed")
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
    check(decodedLegacy?.petRestReminderEnabled == true, "legacy config should default petRestReminderEnabled=true")
    check(decodedLegacy?.petRestReminderIntervalMinutes == 45, "legacy config should default petRestReminderIntervalMinutes=45")
    check(decodedLegacy?.petRestReminderStyle == "random", "legacy config should default petRestReminderStyle=random")
    check(decodedLegacy?.petRestReminderMode == "bubble", "legacy config should default petRestReminderMode=bubble")
    check(decodedLegacy?.petRestBreakDurationMinutes == 5, "legacy config should default petRestBreakDurationMinutes=5")
    check(decodedLegacy?.petRestAggressiveAction == "auto", "legacy config should default petRestAggressiveAction=auto")
    check(ClipperConfig.clampRestReminderIntervalMinutes(0) == 1, "rest interval min clamp failed")
    check(ClipperConfig.clampRestReminderIntervalMinutes(999) == 240, "rest interval max clamp failed")
    check(ClipperConfig.normalizeRestReminderStyle("TSUNDERE") == "tsundere", "rest style normalize failed")
    check(ClipperConfig.normalizeRestReminderStyle("invalid") == "random", "invalid rest style should default to random")
    check(ClipperConfig.normalizeRestReminderMode("AGGRESSIVE") == "aggressive", "rest mode normalize failed")
    check(ClipperConfig.normalizeRestReminderMode("center") == "aggressive", "rest mode center alias failed")
    check(ClipperConfig.normalizeRestReminderMode("unknown") == "bubble", "invalid rest mode should default to bubble")
    check(ClipperConfig.clampRestBreakDurationMinutes(0) == 1, "break duration min clamp failed")
    check(ClipperConfig.clampRestBreakDurationMinutes(180) == 60, "break duration max clamp failed")
    check(ClipperConfig.normalizeRestAggressiveAction("  PLAY-GUITAR ") == "play-guitar", "aggressive action normalize failed")
    check(ClipperConfig.normalizeRestAggressiveAction("   ") == "auto", "blank aggressive action should default to auto")

    // Rest reminder persistence & clamping roundtrip
    var restCfg = ClipperConfig(
        workspaceCheckout: tempDir.path,
        libraryRoot: tempDir.path,
        petRestReminderEnabled: false,
        petRestReminderIntervalMinutes: 300,
        petRestReminderStyle: "tsundere",
        petRestReminderMode: "aggressive",
        petRestBreakDurationMinutes: 90,
        petRestAggressiveAction: "SING-DANCE"
    )
    check(restCfg.petRestReminderIntervalMinutes == 240, "init should clamp rest interval to 240")
    check(restCfg.petRestReminderStyle == "tsundere", "init should preserve tsundere style")
    check(restCfg.petRestReminderMode == "aggressive", "init should preserve aggressive mode")
    check(restCfg.petRestBreakDurationMinutes == 60, "init should clamp break duration to 60")
    check(restCfg.petRestAggressiveAction == "sing-dance", "init should normalize aggressive action")
    restCfg.petRestReminderIntervalMinutes = 25
    restCfg.petRestBreakDurationMinutes = 7
    let restURL = tempDir.appendingPathComponent("rest.json")
    try restCfg.save(to: restURL)
    let loadedRest = ClipperConfig.loadSavedConfig(from: restURL)
    check(loadedRest?.petRestReminderEnabled == false, "rest reminder enabled did not roundtrip")
    check(loadedRest?.petRestReminderIntervalMinutes == 25, "rest reminder interval did not roundtrip")
    check(loadedRest?.petRestReminderStyle == "tsundere", "rest reminder style did not roundtrip")
    check(loadedRest?.petRestReminderMode == "aggressive", "rest reminder mode did not roundtrip")
    check(loadedRest?.petRestBreakDurationMinutes == 7, "rest break duration did not roundtrip")
    check(loadedRest?.petRestAggressiveAction == "sing-dance", "rest aggressive action did not roundtrip")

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

runTest("FuzzyMatcher ranks exact/prefix/camelCase/Pinyin and multi-token queries accurately") {
    let py = FuzzyMatcher.pinyinForms(for: "微信")
    check(py.full == "weixin", "expected weixin, got \(py.full)")
    check(py.initials == "wx", "expected wx, got \(py.initials)")

    let exact = FuzzyMatcher.score(query: "Safari", primary: "Safari")
    let prefix = FuzzyMatcher.score(query: "Saf", primary: "Safari")
    let initials = FuzzyMatcher.score(query: "vsc", primary: "Visual Studio Code")
    let miss = FuzzyMatcher.score(query: "xyz", primary: "Safari")
    check(exact != nil && prefix != nil && exact! > prefix!, "exact should outrank prefix")
    check(initials != nil && initials! > 30, "vsc should match Visual Studio Code")
    check(miss == nil, "xyz should not match Safari")

    let multi = FuzzyMatcher.score(query: "2026 pdf", primary: "2026_research_report.pdf", secondary: ["~/Documents"])
    check(multi != nil, "multi-token query should match")
    let multiMiss = FuzzyMatcher.score(query: "2026 docx", primary: "2026_research_report.pdf")
    check(multiMiss == nil, "missing token should fail multi-token query")
}

runTest("FrecencyStore records usage, applies time decay, and persists atomically") {
    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("siling-frec-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tmp) }
    let file = tmp.appendingPathComponent("frecency.json")

    let now = Date()
    let store = FrecencyStore(fileURL: file)
    store.recordUse(key: "app:com.apple.Safari", at: now)
    store.recordUse(key: "app:com.apple.Safari", at: now)
    store.recordUse(key: "app:com.apple.Notes", at: now.addingTimeInterval(-30 * 86_400))

    let safariScore = store.score(for: "app:com.apple.Safari", at: now)
    let notesScore = store.score(for: "app:com.apple.Notes", at: now)
    check(safariScore > notesScore && notesScore > 0, "frequent recent item must outrank stale item")

    let reloaded = FrecencyStore(fileURL: file)
    check(reloaded.allEntries()["app:com.apple.Safari"]?.count == 2, "frecency persistence mismatch")
}

runTest("ClipboardHistoryStore captures text/link/image/files, deduplicates, honors privacy markers, and preserves pins") {
    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("siling-cliphist-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tmp) }

    let store = ClipboardHistoryStore(storageDir: tmp, maxItems: 20, retentionDays: 30)
    let pb = NSPasteboard.withUniqueName()
    defer { pb.releaseGlobally() }

    // 1. Plain text capture
    pb.clearContents()
    pb.setString("Hello Siling Launcher", forType: .string)
    let t1 = store.capture(from: pb, sourceAppName: "Notes", sourceBundleId: "com.apple.Notes")
    check(t1?.kind == .text && t1?.plainText == "Hello Siling Launcher", "expected text item")

    // 2. Link capture
    pb.clearContents()
    pb.setString("https://arxiv.org/abs/2501.00001", forType: .string)
    let l1 = store.capture(from: pb, sourceAppName: "Safari", sourceBundleId: "com.apple.Safari")
    check(l1?.kind == .link && l1?.urlString == "https://arxiv.org/abs/2501.00001", "expected link item")

    // 3. Deduplication bumps existing item instead of duplicating
    pb.clearContents()
    pb.setString("Hello Siling Launcher", forType: .string)
    let t1Dup = store.capture(from: pb, sourceAppName: "Notes", sourceBundleId: "com.apple.Notes")
    check(t1Dup?.id == t1?.id && store.count == 2, "duplicate text should bump existing item, count=\(store.count)")

    // 4. Privacy filter: ConcealedType must be skipped
    pb.clearContents()
    let secretItem = NSPasteboardItem()
    secretItem.setString("super-secret-password", forType: .string)
    secretItem.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"))
    pb.writeObjects([secretItem])
    check(store.capture(from: pb, sourceAppName: "1Password", sourceBundleId: "com.apple.Safari") == nil, "concealed pasteboard item must be skipped")

    // 5. Privacy filter: excluded bundle ID must be skipped
    pb.clearContents()
    pb.setString("keychain-token", forType: .string)
    check(store.capture(from: pb, sourceAppName: "Passwords", sourceBundleId: "com.apple.Passwords") == nil, "excluded password app must be skipped")

    // 6. Image capture & disk persistence
    let bmp = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: 8, pixelsHigh: 6,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
    )!
    let pngData = bmp.representation(using: .png, properties: [:])!
    pb.clearContents()
    pb.setData(pngData, forType: .png)
    let imgItem = store.capture(from: pb, sourceAppName: "Screenshot", sourceBundleId: "com.apple.screencaptureui")
    check(imgItem?.kind == .image && imgItem?.imageWidth == 8 && imgItem?.imageHeight == 6, "expected 8x6 image item")
    check(imgItem.flatMap { store.imageURL(for: $0) } != nil, "image file should exist on disk")

    // 7. Pinning preserves item across clear(includePinned: false) and reload
    if let id = l1?.id {
        let pinned = store.togglePin(id: id)
        check(pinned?.isPinned == true, "togglePin should pin item")
    }
    let cleared = store.clear(includePinned: false)
    check(cleared == 2 && store.count == 1, "clear should remove 2 unpinned items and keep 1 pinned, got count=\(store.count)")

    let reloaded = ClipboardHistoryStore(storageDir: tmp, maxItems: 20, retentionDays: 30)
    check(reloaded.count == 1 && reloaded.allItems().first?.isPinned == true, "pinned item should survive disk reload")

    // 8. ClipboardTransientGuard suppresses cleanly
    ClipboardTransientGuard.shared.beginSuppression()
    check(ClipboardTransientGuard.shared.isSuppressed, "guard should be suppressed while active")
    ClipboardTransientGuard.shared.endSuppression(graceSeconds: 0)
}

runTest("AppSearchIndex scans bundles and matches localized, English, Pinyin, and frecency") {
    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("siling-apps-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tmp) }

    func makeFakeApp(name: String, bundleId: String, displayName: String? = nil, backgroundOnly: Bool = false) throws {
        let contents = tmp.appendingPathComponent("\(name).app/Contents", isDirectory: true)
        try FileManager.default.createDirectory(at: contents, withIntermediateDirectories: true)
        var plist: [String: Any] = [
            "CFBundleIdentifier": bundleId,
            "CFBundleName": name,
        ]
        if let dn = displayName { plist["CFBundleDisplayName"] = dn }
        if backgroundOnly { plist["LSBackgroundOnly"] = true }
        let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        try data.write(to: contents.appendingPathComponent("Info.plist"))
    }

    try makeFakeApp(name: "WeChat", bundleId: "com.tencent.xinWeChat")
    try makeFakeApp(name: "微信助手", bundleId: "com.example.wxhelper")
    try makeFakeApp(name: "Visual Studio Code", bundleId: "com.microsoft.VSCode")
    try makeFakeApp(name: "HiddenHelper", bundleId: "com.example.helper", backgroundOnly: true)

    let index = AppSearchIndex(directories: [tmp], explicitApps: [])
    let scanned = index.scanNow()
    check(scanned.count == 3, "background-only helper should be skipped, expected 3 apps, got \(scanned.count)")

    let vscHits = index.search(query: "vsc")
    check(vscHits.first?.bundleId == "com.microsoft.VSCode", "vsc should rank Visual Studio Code first")

    let wxHits = index.search(query: "wxzs")
    check(wxHits.first?.bundleId == "com.example.wxhelper", "pinyin initials wxzs should match 微信助手")

    let frec = FrecencyStore(fileURL: nil)
    frec.recordUse(key: "app:com.tencent.xinWeChat")
    frec.recordUse(key: "app:com.tencent.xinWeChat")
    let emptyHits = index.search(query: "", frecency: frec)
    check(emptyHits.first?.bundleId == "com.tencent.xinWeChat", "frecency should bubble most-used app first on empty query")
}

runTest("FileSearchRanker filters noisy paths and ranks by fuzzy match, Pinyin, and recency") {
    let now = Date()
    let home = "/Users/tester"
    let candidates: [FileSearchResult] = [
        FileSearchResult(path: "\(home)/Library/Caches/report.pdf", modifiedAt: now),
        FileSearchResult(path: "\(home)/Projects/app/node_modules/report.js", modifiedAt: now),
        FileSearchResult(path: "\(home)/Projects/repo/.git/config", modifiedAt: now),
        FileSearchResult(path: "\(home)/Documents/2026年度报告.pdf", modifiedAt: now.addingTimeInterval(-3600)),
        FileSearchResult(path: "\(home)/Documents/archive/old_report.pdf", modifiedAt: now.addingTimeInterval(-60 * 86_400)),
        FileSearchResult(path: "\(home)/Desktop/report.pdf", modifiedAt: now.addingTimeInterval(-60)),
    ]

    let ranked = FileSearchRanker.rank(candidates: candidates, query: "report", homeDir: home, now: now)
    check(ranked.count == 2, "noisy cache/node_modules/.git paths must be excluded, got \(ranked.count)")
    check(ranked.first?.path == "\(home)/Desktop/report.pdf", "exact recent report.pdf should rank first")

    let pinyinRanked = FileSearchRanker.rank(candidates: candidates, query: "ndbg", homeDir: home, now: now)
    check(pinyinRanked.first?.name == "2026年度报告.pdf", "pinyin initials ndbg should match 2026年度报告.pdf")
}

runTest("ClipperConfig persists Quick Launcher and Clipboard History settings with legacy fallback") {
    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("siling-launchercfg-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tmp) }
    try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)

    var cfg = ClipperConfig(workspaceCheckout: tmp.path, libraryRoot: tmp.path, port: 3081)
    cfg.launcherEnabled = false
    cfg.launcherAnchorMode = "dock"
    cfg.clipboardHistoryEnabled = true
    cfg.clipboardHistoryMaxItems = 500
    cfg.clipboardHistoryRetentionDays = 14
    cfg.clipboardAutoPaste = false

    let url = tmp.appendingPathComponent("siling.json")
    try cfg.save(to: url)
    let loaded = ClipperConfig.loadSavedConfig(from: url)
    check(loaded == cfg, "launcher config round-trip failed")

    // Legacy JSON without new keys should decode cleanly with defaults
    let legacy = #"{"workspaceCheckout":"/tmp","libraryRoot":"/tmp","port":3081}"#
    let legacyURL = tmp.appendingPathComponent("legacy.json")
    try legacy.write(to: legacyURL, atomically: true, encoding: .utf8)
    let decodedLegacy = ClipperConfig.loadSavedConfig(from: legacyURL)
    check(decodedLegacy?.launcherEnabled == true && decodedLegacy?.clipboardHistoryMaxItems == 200 && decodedLegacy?.launcherAnchorMode == "auto", "legacy defaults mismatch")
    check(decodedLegacy?.screenshotHotkeysEnabled == true && decodedLegacy?.screenshotAutoDetectElements == true, "legacy screenshot defaults mismatch")
}

runTest("ScreenCoordinateConverter handles AppKit/CG/Retina pixel crop and Vision rects accurately") {
    let primaryH: CGFloat = 1000
    let cgPt = ScreenCoordinateConverter.appKitToCGPoint(CGPoint(x: 200, y: 750), primaryScreenHeight: primaryH)
    check(cgPt == CGPoint(x: 200, y: 250), "expected CG (200,250), got \(cgPt)")

    let appRect = ScreenCoordinateConverter.cgToAppKitRect(CGRect(x: 100, y: 150, width: 300, height: 200), primaryScreenHeight: primaryH)
    check(appRect == CGRect(x: 100, y: 650, width: 300, height: 200), "unexpected AppKit rect \(appRect)")

    let roundTrip = ScreenCoordinateConverter.appKitToCGRect(appRect, primaryScreenHeight: primaryH)
    check(roundTrip == CGRect(x: 100, y: 150, width: 300, height: 200), "round-trip CG rect mismatch")

    // Retina 2x display on secondary monitor offset at x = 1440
    let displayFrame = CGRect(x: 1440, y: 0, width: 1000, height: 800)
    let selection = CGRect(x: 1540, y: 500, width: 200, height: 100)
    let crop = ScreenCoordinateConverter.pixelCropRect(
        selectionAppKitRect: selection,
        displayAppKitFrame: displayFrame,
        imagePixelWidth: 2000,
        imagePixelHeight: 1600
    )
    // localX = 100 -> pxX = 200; localTopY = 800 - 600 = 200 -> pxY = 400; width = 400; height = 200
    check(crop == CGRect(x: 200, y: 400, width: 400, height: 200), "unexpected Retina pixel crop \(String(describing: crop))")

    let visionAppKit = ScreenCoordinateConverter.visionNormalizedRectToAppKit(
        CGRect(x: 0.1, y: 0.25, width: 0.5, height: 0.5),
        displayAppKitFrame: displayFrame
    )
    check(visionAppKit == CGRect(x: 1540, y: 200, width: 500, height: 400), "unexpected Vision AppKit rect \(visionAppKit)")
}

runTest("SnapBoxResolver builds deduplicated innermost-to-window hierarchy and cycles depth safely") {
    let display = CGRect(x: 0, y: 0, width: 1440, height: 900)
    let pt = CGPoint(x: 300, y: 400)
    let win = SnapBoxCandidate(rect: CGRect(x: 100, y: 100, width: 800, height: 600), source: .window, ownerName: "Preview", ownerPID: 42)
    let axSmall = SnapBoxCandidate(rect: CGRect(x: 250, y: 350, width: 160, height: 120), source: .axElement, label: "图表")
    let axDup = SnapBoxCandidate(rect: CGRect(x: 251, y: 349, width: 161, height: 121), source: .axElement, label: "重复")
    let visionCard = SnapBoxCandidate(rect: CGRect(x: 200, y: 300, width: 320, height: 240), source: .visionRect, label: "方框")
    let unrelated = SnapBoxCandidate(rect: CGRect(x: 900, y: 700, width: 120, height: 120), source: .axElement, label: "远处")

    let hierarchy = SnapBoxResolver.buildHierarchy(
        at: pt,
        displayFrame: display,
        windowCandidate: win,
        axCandidates: [axSmall, axDup, unrelated],
        visionCandidates: [visionCard]
    )
    check(hierarchy.count == 4, "expected [axSmall, visionCard, window, display], got \(hierarchy.count)")
    check(hierarchy[0].source == .axElement && hierarchy[1].source == .visionRect && hierarchy[2].source == .window, "unexpected hierarchy order")
    check(SnapBoxResolver.cycledDepthIndex(current: 0, delta: -1, count: 4) == 3, "negative wrap failed")
    check(SnapBoxResolver.cycledDepthIndex(current: 3, delta: 1, count: 4) == 0, "positive wrap failed")
}

runTest("PinnedImageGeometry clamps scale/opacity and preserves anchor during zoom") {
    check(PinnedImageGeometry.clampScale(0.05) == PinnedImageGeometry.minScale, "min scale clamp failed")
    check(PinnedImageGeometry.clampScale(9.0) == PinnedImageGeometry.maxScale, "max scale clamp failed")
    check(PinnedImageGeometry.clampOpacity(0.1) == PinnedImageGeometry.minOpacity, "min opacity clamp failed")

    let base = CGSize(width: 200, height: 100)
    let current = CGRect(x: 400, y: 300, width: 200, height: 100)
    let zoomed = PinnedImageGeometry.scaledFrame(
        currentFrame: current,
        baseSize: base,
        nextScale: 2.0,
        anchorPoint: CGPoint(x: 500, y: 350) // exact center
    )
    check(zoomed == CGRect(x: 300, y: 250, width: 400, height: 200), "centered 2x zoom frame mismatch: \(zoomed)")

    let vis = CGRect(x: 0, y: 0, width: 1000, height: 800)
    let placed = PinnedImageGeometry.initialFrameForImageSize(CGSize(width: 2000, height: 1000), near: CGPoint(x: 500, y: 400), in: vis)
    check(placed.scale < 1.0 && placed.frame.width <= 781 && placed.frame.height <= 625, "oversized image should fit visible frame")
}

runTest("ScreenshotStaging encodes PNG, samples pixel HEX, and prunes old staged files") {
    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("siling-shots-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tmp) }

    // Create a solid 4x4 Siling crimson (#E02424) CGImage
    let cs = CGColorSpaceCreateDeviceRGB()
    let ctx = CGContext(
        data: nil,
        width: 4,
        height: 4,
        bitsPerComponent: 8,
        bytesPerRow: 16,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    )!
    ctx.setFillColor(red: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 1.0)
    ctx.fill(CGRect(x: 0, y: 0, width: 4, height: 4))
    let img = ctx.makeImage()!

    let hex = ScreenshotStaging.sampleHexColor(in: img, pixelX: 2, pixelY: 2)
    check(hex == "#E02424", "expected #E02424, got \(String(describing: hex))")

    let png = ScreenshotStaging.encodePNG(img)
    check(png != nil && png!.count > 24, "PNG encoding failed")

    for i in 0..<5 {
        _ = try ScreenshotStaging.saveStagedPNG(png!, libraryRoot: tmp.path, prefix: "test-\(i)", maxFiles: 3)
        Thread.sleep(forTimeInterval: 0.01)
    }
    let dir = ScreenshotStaging.screenshotsDirectory(libraryRoot: tmp.path)
    let remaining = (try? FileManager.default.contentsOfDirectory(atPath: dir.path).filter { $0.hasSuffix(".png") }) ?? []
    check(remaining.count == 3, "expected 3 pruned screenshots, got \(remaining.count)")
}

runTest("ClipBucketPicker prioritizes active buckets, preserves stable pill order, and promotes current or new buckets") {
    let baskets = [
        ClipBasketSummary(id: "b-arch-1", title: "旧归档A", status: "archived", count: 4),
        ClipBasketSummary(id: "b-act-1", title: "VLA论文调研", status: "active", count: 3),
        ClipBasketSummary(id: "b-act-2", title: "工程重构与性能优化清单", status: "active", count: 2),
        ClipBasketSummary(id: "b-act-3", title: "会议速记", status: "active", count: 1),
        ClipBasketSummary(id: "b-arch-2", title: "旧归档B", status: "archived", count: 5),
        ClipBasketSummary(id: "b-arch-3", title: "旧归档C", status: "archived", count: 2),
    ]

    let p1 = ClipBucketPicker.partition(baskets: baskets, currentBasketId: "b-act-1", maxInlineCount: 4)
    check(p1.inline.map(\.id) == ["b-act-1", "b-act-2", "b-act-3", "b-arch-1"], "active baskets should precede archived: \(p1.inline.map(\.id))")
    check(p1.overflow.map(\.id) == ["b-arch-2", "b-arch-3"], "overflow mismatch: \(p1.overflow.map(\.id))")

    // Switching to another already-inline bucket keeps pill positions completely stable
    let p2 = ClipBucketPicker.partition(
        baskets: baskets,
        currentBasketId: "b-act-3",
        pinnedOrder: p1.orderedIds,
        maxInlineCount: 4
    )
    check(p2.inline.map(\.id) == p1.inline.map(\.id), "switching inline bucket must not reorder pills")

    // Switching to an overflow bucket promotes it into inline slot without losing others
    let p3 = ClipBucketPicker.partition(
        baskets: baskets,
        currentBasketId: "b-arch-3",
        pinnedOrder: p1.orderedIds,
        maxInlineCount: 4
    )
    check(p3.inline.contains(where: { $0.id == "b-arch-3" }), "selected overflow bucket must become visible inline")
    check(p3.inline.count == 4 && p3.overflow.count == 2, "partition sizes mismatch")

    // Creating a brand-new bucket promotes it to the front of inline pills
    let withNew = [ClipBasketSummary(id: "b-new", title: "新建主题", status: "active", count: 1)] + baskets
    let p4 = ClipBucketPicker.partition(
        baskets: withNew,
        currentBasketId: "b-new",
        pinnedOrder: p1.orderedIds,
        maxInlineCount: 4
    )
    check(p4.inline.first?.id == "b-new", "newly created bucket should appear first")
    check(ClipBucketPicker.pillTitle(for: baskets[2], maxChars: 6) == "工程重构与…", "pill truncation failed")
    check(ClipBucketPicker.resolveBasketTitle(basketId: "b-act-1", explicitTitle: nil, baskets: baskets) == "VLA论文调研", "resolveBasketTitle fallback failed")
}

runTest("DshClient interactive clip bucket switching remembers last-used bucket across addClip and moveClipItems") {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("siling-bucket-e2e-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let thisFile = URL(fileURLWithPath: #filePath)
    let repoRoot = thisFile.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let clipModuleURL = repoRoot.appendingPathComponent("apps/workspace/workspace/capture/clip.mjs")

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
    const token = 'BUCKET_TOKEN_99'
    const cookieVal = 'dsh_owner=BUCKET_COOKIE_99'
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/' && url.searchParams.get('token') === token) {
        res.writeHead(303, { Location: './', 'Set-Cookie': cookieVal + '; Path=/; HttpOnly; SameSite=Strict' })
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
    check(port > 0, "failed to start bucket E2E server")

    let cfg = ClipperConfig(workspaceCheckout: tempDir.path, libraryRoot: tempDir.path, port: port, autoStartWorkspace: false)
    try FileManager.default.createDirectory(at: cfg.runtimeDirectory, withIntermediateDirectories: true)
    try "dsh web: http://127.0.0.1:\(port)/?token=BUCKET_TOKEN_99\n".write(to: cfg.webLogURL, atomically: true, encoding: .utf8)

    let client = DshClient(config: cfg)
    let sema = DispatchSemaphore(value: 0)
    var asyncError: Error?
    var firstAdd: ClipAddResponse?
    var movedNew: ClipMoveItemResponse?
    var secondAdd: ClipAddResponse?
    var movedBack: ClipMoveItemResponse?
    var thirdAdd: ClipAddResponse?

    Task {
        do {
            let add1 = try await client.addClip(CapturedClipPayload(text: "第一段剪藏", appName: "Safari"))
            firstAdd = add1
            let itemId1 = add1.item?.id ?? ""
            let move1 = try await client.moveClipItems(
                fromBasketId: add1.basketId,
                toBasketId: nil,
                itemIds: [itemId1],
                createNew: true,
                newTitle: "新研究桶",
                activateTarget: true
            )
            movedNew = move1
            // No interaction on second clip -> should stay in "新研究桶"
            let add2 = try await client.addClip(CapturedClipPayload(text: "第二段默认进上次桶", appName: "Chrome"))
            secondAdd = add2
            // Move second clip back to initial bucket -> becomes new last-used bucket
            let move2 = try await client.moveClipItems(
                fromBasketId: add2.basketId,
                toBasketId: add1.basketId,
                itemIds: [add2.item?.id ?? ""],
                createNew: false,
                activateTarget: true
            )
            movedBack = move2
            // Third clip without interaction -> lands in initial bucket
            thirdAdd = try await client.addClip(CapturedClipPayload(text: "第三段跟随切回的桶", appName: "Terminal"))
        } catch {
            asyncError = error
        }
        sema.signal()
    }

    check(sema.wait(timeout: .now() + 8) == .success, "bucket E2E timed out")
    check(asyncError == nil, "bucket E2E error: \(String(describing: asyncError))")
    check(firstAdd?.item?.id.isEmpty == false, "addClip should decode item.id")
    check((firstAdd?.baskets?.count ?? 0) == 1, "addClip should decode baskets list")
    check(movedNew?.movedTo.title == "新研究桶" && movedNew?.movedTo.createdNew == true, "createNew bucket failed")
    check(movedNew?.activeBasketId == movedNew?.movedTo.id, "activateTarget should update activeBasketId")
    check(secondAdd?.basketId == movedNew?.movedTo.id && secondAdd?.count == 2, "untouched clip must land in last-used bucket")
    check(movedBack?.movedTo.id == firstAdd?.basketId && movedBack?.activeBasketId == firstAdd?.basketId, "move back failed")
    check(thirdAdd?.basketId == firstAdd?.basketId && thirdAdd?.count == 2, "third clip should follow switched last-used bucket")
}

runTest("ScreenshotAnnotationStore manages commit, undo/redo, grouped eraser strokes, and hit testing") {
    let store = ScreenshotAnnotationStore()
    check(store.isEmpty && !store.canUndo && !store.canRedo, "fresh store must be empty")

    // Meaningless tiny rectangle and whitespace-only text must be ignored
    store.commit(AnnotationItem(geometry: .rectangle(rect: CGRect(x: 10, y: 10, width: 1, height: 1), filled: false)))
    store.commit(AnnotationItem(geometry: .text(origin: CGPoint(x: 20, y: 40), text: "   \n ", fontSize: 18)))
    check(store.items.isEmpty && !store.canUndo, "meaningless drafts must not commit")

    let rectItem = AnnotationItem(
        geometry: .rectangle(rect: CGRect(x: 100, y: 100, width: 80, height: 60), filled: false),
        color: .crimson,
        lineWidth: 4.0
    )
    let filledEllipse = AnnotationItem(
        geometry: .ellipse(rect: CGRect(x: 220, y: 100, width: 60, height: 60), filled: true),
        color: .sky,
        lineWidth: 3.0
    )
    let arrowItem = AnnotationItem(
        geometry: .arrow(start: CGPoint(x: 20, y: 20), end: CGPoint(x: 120, y: 20)),
        color: .orange,
        lineWidth: 4.0
    )
    let textItem = AnnotationItem(
        geometry: .text(origin: CGPoint(x: 300, y: 200), text: "关键结论", fontSize: 20),
        color: .white,
        lineWidth: 3.0
    )

    store.commit(rectItem)
    store.commit(filledEllipse)
    store.commit(arrowItem)
    store.commit(textItem)
    check(store.items.count == 4 && store.canUndo && !store.canRedo, "expected 4 committed annotations")

    // Hollow rectangle hits its border, misses its interior center
    check(ScreenshotAnnotationStore.hitTest(rectItem, at: CGPoint(x: 100, y: 130)), "hollow rect border must hit")
    check(!ScreenshotAnnotationStore.hitTest(rectItem, at: CGPoint(x: 140, y: 130)), "hollow rect center must miss")
    // Filled ellipse hits its center
    check(ScreenshotAnnotationStore.hitTest(filledEllipse, at: CGPoint(x: 250, y: 130)), "filled ellipse center must hit")
    // Arrow hits midpoint, misses far point
    check(ScreenshotAnnotationStore.hitTest(arrowItem, at: CGPoint(x: 70, y: 22)), "arrow shaft must hit")
    check(!ScreenshotAnnotationStore.hitTest(arrowItem, at: CGPoint(x: 70, y: 80)), "far point must miss arrow")
    // Text bounding box aligns maxY == origin.y and hits inside box
    let tBox = ScreenshotAnnotationStore.textBoundingRect(text: "关键结论", fontSize: 20, origin: CGPoint(x: 300, y: 200))
    check(abs(tBox.maxY - 200) < 0.5, "text bounding rect top must align with origin.y")
    check(ScreenshotAnnotationStore.hitTest(textItem, at: CGPoint(x: tBox.midX, y: tBox.midY)), "text center must hit")

    // Undo / Redo round-trip
    check(store.undo() && store.items.count == 3 && store.canRedo, "undo should remove latest item")
    check(store.redo() && store.items.count == 4 && !store.canRedo, "redo should restore item")

    // Grouped eraser stroke removes two annotations in ONE undo entry
    store.beginEraserStroke()
    check(store.eraseDuringStroke(at: CGPoint(x: 100, y: 130), radius: 10), "eraser should remove hollow rect")
    check(store.eraseDuringStroke(at: CGPoint(x: 70, y: 20), radius: 10), "eraser should remove arrow")
    store.endEraserStroke()
    check(store.items.count == 2, "grouped eraser stroke should leave 2 items")
    check(store.undo() && store.items.count == 4, "single undo must restore all items removed in one eraser drag")

    // Clear all is also undoable
    store.clearAll()
    check(store.items.isEmpty && store.canUndo, "clearAll should empty items and remain undoable")
    check(store.undo() && store.items.count == 4, "undo after clearAll must restore all items")
}

runTest("ScreenshotAnnotationRenderer constrains Shift shapes/angles and composites annotations at Retina scale") {
    // 1. Shift square constraint across positive & negative drag quadrants
    let sqPos = ScreenshotAnnotationRenderer.constrainedRect(
        from: CGPoint(x: 50, y: 50),
        to: CGPoint(x: 110, y: 80),
        keepSquare: true
    )
    check(sqPos == CGRect(x: 50, y: 50, width: 60, height: 60), "positive Shift square mismatch: \(sqPos)")
    let sqNeg = ScreenshotAnnotationRenderer.constrainedRect(
        from: CGPoint(x: 100, y: 100),
        to: CGPoint(x: 70, y: 40),
        keepSquare: true
    )
    check(sqNeg == CGRect(x: 40, y: 40, width: 60, height: 60), "negative Shift square mismatch: \(sqNeg)")

    // 2. Shift 45-degree angle snapping
    let snapped = ScreenshotAnnotationRenderer.constrainedEndpoint(
        from: CGPoint(x: 0, y: 0),
        to: CGPoint(x: 100, y: 12),
        snapAngle: true
    )
    check(abs(snapped.y) < 0.01 && snapped.x > 99, "near-horizontal Shift line must snap to 0 deg: \(snapped)")

    // 3. Tapered arrow polygon & smooth polyline paths
    let arrowPath = ScreenshotAnnotationRenderer.taperedArrowPath(
        from: CGPoint(x: 10, y: 10),
        to: CGPoint(x: 110, y: 10),
        lineWidth: 4.0
    )
    check(!arrowPath.isEmpty && arrowPath.boundingBox.width >= 99, "tapered arrow path should span from tail to tip")
    let polyPath = ScreenshotAnnotationRenderer.smoothPolylinePath(points: [
        CGPoint(x: 0, y: 0), CGPoint(x: 20, y: 15), CGPoint(x: 40, y: 5),
    ])
    check(!polyPath.isEmpty && polyPath.boundingBox.width >= 39, "smooth polyline path should span control points")

    // 4. Build a 200x200 2x-Retina test image (logical 100x100 at display offset (50, 80))
    // Left half solid dark blue, right half solid white -> allows testing both mosaic mixing & drawing pixels
    let w = 200
    let h = 200
    let cs = CGColorSpaceCreateDeviceRGB()
    let baseCtx = CGContext(
        data: nil,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: w * 4,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    )!
    baseCtx.setFillColor(NSColor(srgbRed: 0.1, green: 0.2, blue: 0.8, alpha: 1).cgColor)
    baseCtx.fill(CGRect(x: 0, y: 0, width: 100, height: 200))
    baseCtx.setFillColor(NSColor.white.cgColor)
    baseCtx.fill(CGRect(x: 100, y: 0, width: 100, height: 200))
    let baseImg = baseCtx.makeImage()!

    let selLocal = CGRect(x: 50, y: 80, width: 100, height: 100)

    // Empty annotations must short-circuit and return exact same CGImage instance (0ms path)
    let passthrough = ScreenshotAnnotationRenderer.composite(
        croppedImage: baseImg,
        selectionLocalRect: selLocal,
        annotations: []
    )
    check(passthrough === baseImg, "empty annotations must return original CGImage with zero overhead")

    // Composite a crimson filled rectangle, an arrow, a pixelate mosaic across the color seam, a blur, and text
    let items: [AnnotationItem] = [
        AnnotationItem(
            geometry: .mosaic(rect: CGRect(x: 85, y: 90, width: 30, height: 30), style: .pixelate, intensity: 12),
            color: .white,
            lineWidth: 4
        ),
        AnnotationItem(
            geometry: .mosaic(rect: CGRect(x: 85, y: 130, width: 30, height: 25), style: .blur, intensity: 10),
            color: .white,
            lineWidth: 4
        ),
        AnnotationItem(
            geometry: .rectangle(rect: CGRect(x: 110, y: 95, width: 30, height: 30), filled: true),
            color: .crimson,
            lineWidth: 4
        ),
        AnnotationItem(
            geometry: .arrow(start: CGPoint(x: 60, y: 160), end: CGPoint(x: 135, y: 160)),
            color: .green,
            lineWidth: 4
        ),
        AnnotationItem(
            geometry: .text(origin: CGPoint(x: 58, y: 145), text: "OK", fontSize: 18),
            color: .yellow,
            lineWidth: 3
        ),
    ]

    let composited = ScreenshotAnnotationRenderer.composite(
        croppedImage: baseImg,
        selectionLocalRect: selLocal,
        annotations: items
    )
    check(composited.width == w && composited.height == h, "composited image must preserve Retina pixel dimensions")

    // Helper to sample pixel RGB at top-left pixel coords (px, py)
    func sampleHex(_ img: CGImage, x: Int, y: Int) -> String {
        ScreenshotStaging.sampleHexColor(in: img, pixelX: x, pixelY: y) ?? ""
    }

    // Center of crimson rectangle is at logical (125, 110) -> local-from-sel (75, 30) -> Retina top-left (150, 140)
    // Original image there was pure white (#FFFFFF); filled crimson changes it distinctly!
    let beforeRect = sampleHex(baseImg, x: 150, y: 140)
    let afterRect = sampleHex(composited, x: 150, y: 140)
    check(beforeRect == "#FFFFFF" && afterRect != "#FFFFFF", "filled crimson rectangle must alter Retina pixels (got \(afterRect))")

    // Green arrow shaft passes through logical (110, 160) -> local (60, 80) -> Retina top-left (120, 40)
    let beforeArrow = sampleHex(baseImg, x: 120, y: 40)
    let afterArrow = sampleHex(composited, x: 120, y: 40)
    check(beforeArrow == "#FFFFFF" && afterArrow != "#FFFFFF", "green arrow must paint over Retina pixels (got \(afterArrow))")

    // Untouched bottom-right corner at logical (145, 85) -> local (95, 5) -> Retina top-left (190, 190) stays #FFFFFF
    check(sampleHex(composited, x: 190, y: 190) == "#FFFFFF", "untouched background pixels must remain intact")
}

runTest("VisualEdgeBoxDetector detects dark-mode & light cards and SnapBoxResolver ranks pixelEdge + skips micro noise") {
    let w = 640
    let h = 400
    let cs = CGColorSpaceCreateDeviceRGB()
    let ctx = CGContext(
        data: nil,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: w * 4,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    )!

    // Dark-mode desktop background (#181B22)
    ctx.setFillColor(NSColor(srgbRed: 24.0 / 255.0, green: 27.0 / 255.0, blue: 34.0 / 255.0, alpha: 1.0).cgColor)
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))

    // Card 1: subtle dark card on left (AppKit bottom-left: x=40..240, y=80..320) with subtle border
    let card1 = CGRect(x: 40, y: 80, width: 200, height: 240)
    ctx.setFillColor(NSColor(srgbRed: 38.0 / 255.0, green: 43.0 / 255.0, blue: 54.0 / 255.0, alpha: 1.0).cgColor)
    ctx.fill(card1)
    ctx.setStrokeColor(NSColor(srgbRed: 72.0 / 255.0, green: 80.0 / 255.0, blue: 98.0 / 255.0, alpha: 1.0).cgColor)
    ctx.setLineWidth(2.0)
    ctx.stroke(card1)

    // Card 2: crisp light dialog card on right (AppKit bottom-left: x=320..560, y=120..300)
    let card2 = CGRect(x: 320, y: 120, width: 240, height: 180)
    ctx.setFillColor(NSColor(srgbRed: 0.96, green: 0.97, blue: 0.99, alpha: 1.0).cgColor)
    ctx.fill(card2)

    let img = ctx.makeImage()!
    let display = CGRect(x: 0, y: 0, width: 1280, height: 800) // 2x logical display
    let boxes = VisualEdgeBoxDetector.detectBoxes(in: img, displayFrame: display)
    check(!boxes.isEmpty, "VisualEdgeBoxDetector should find cards in dark/light scene")

    // Expected AppKit rects at 2x logical scaling: card1 -> (80, 160, 400, 480), card2 -> (640, 240, 480, 360)
    let expectedCard1 = CGRect(x: 80, y: 160, width: 400, height: 480)
    let expectedCard2 = CGRect(x: 640, y: 240, width: 480, height: 360)
    check(
        boxes.contains(where: { SnapBoxResolver.iou($0.rect, expectedCard1) >= 0.85 }),
        "expected dark card box near \(expectedCard1), got \(boxes.map(\.rect))"
    )
    check(
        boxes.contains(where: { SnapBoxResolver.iou($0.rect, expectedCard2) >= 0.85 }),
        "expected light card box near \(expectedCard2), got \(boxes.map(\.rect))"
    )

    // SnapBoxResolver: defaultDepthIndex skips 14x14 micro-fragment when a meaningful card exists
    let pt = CGPoint(x: 200, y: 300)
    let tiny = SnapBoxCandidate(rect: CGRect(x: 193, y: 293, width: 14, height: 14), source: .axElement, label: "微图标")
    let edgeCard = SnapBoxCandidate(rect: expectedCard1, source: .pixelEdge, label: "画面区块")
    let visionDup = SnapBoxCandidate(rect: expectedCard1.insetBy(dx: -2, dy: -2), source: .visionRect, label: "轮廓")
    let win = SnapBoxCandidate(rect: CGRect(x: 0, y: 0, width: 1280, height: 800), source: .window, ownerName: "App")
    let hierarchy = SnapBoxResolver.buildHierarchy(
        at: pt,
        displayFrame: display,
        windowCandidate: win,
        axCandidates: [tiny],
        visionCandidates: [visionDup],
        edgeCandidates: [edgeCard]
    )
    check(hierarchy.count == 3, "near-identical vision contour should dedup into pixelEdge card, got \(hierarchy.count)")
    check(hierarchy[1].source == .pixelEdge, "pixelEdge should win tie over visionRect")
    check(SnapBoxResolver.defaultDepthIndex(in: hierarchy) == 1, "defaultDepthIndex should skip 14x14 fragment to pick card")
}

runTest("PinnedTextCardRenderer renders Retina clipboard text cards and rejects blank input") {
    check(PinnedTextCardRenderer.render(text: "   \n\t ") == nil, "blank text must return nil")

    let prose = PinnedTextCardRenderer.render(text: "核心结论：将截图写入剪贴板，贴图严格读取剪贴板最新一条。", backingScale: 2.0)
    check(prose != nil, "expected valid Retina prose card")
    if let prose {
        check(prose.logicalSize.width >= 140 && prose.logicalSize.height >= 52, "prose logical size too small")
        check(prose.cgImage.width == Int(round(prose.logicalSize.width * 2.0)), "Retina width scale mismatch")
        check(prose.cgImage.height == Int(round(prose.logicalSize.height * 2.0)), "Retina height scale mismatch")
    }

    let code = PinnedTextCardRenderer.render(text: "cd apps/desktop-macos && ./build_app.sh", backingScale: 2.0)
    check(code != nil && code!.cgImage.width > 200, "expected valid Retina code card")
}

runTest("PetCenterStageChoreographer and PetStateController run full detach -> dash -> leap -> countdown -> return lifecycle") {
    let visible = CGRect(x: 0, y: 0, width: 1440, height: 900)
    let petBase = PetSizePreset.medium.pointSize
    let cardSize = CGSize(width: 416, height: 290)
    let layout = PetCenterStageLayout.compute(visibleFrame: visible, petBaseSize: petBase, cardSize: cardSize)

    check(abs(layout.cardFrame.midX - visible.midX) <= 1.0, "center break card must be horizontally centered")
    check(abs(layout.petTargetAnchor.x - layout.cardFrame.midX) <= 1.0, "pet anchor must align horizontally with card center")
    check(abs(layout.petTargetAnchor.y - (layout.cardFrame.maxY - 8.0)) <= 1.0, "pet feet should perch atop card upper rim")
    check(layout.heroScale > 1.2, "hero scale should emphasize pet at center stage")

    // Action resolution across auto style, explicit extra action, edge-dock rejection, standard state, and nil fallback
    let extraActions: [PetExtraAction] = [
        PetExtraAction(id: "play-guitar", label: "弹吉他", row: 1, frameDurations: [0.14, 0.14]),
        PetExtraAction(id: "edge-cling-right", label: "吸附右边缘", row: 2, frameDurations: [0.3, 0.3], dockEdge: .right),
        PetExtraAction(id: "rest-reminder", label: "提醒休息（温柔）", row: 6, frameDurations: [0.3, 0.3]),
        PetExtraAction(id: "rest-reminder-tsundere", label: "提醒休息（傲娇）", row: 7, frameDurations: [0.3, 0.3]),
    ]
    let manifest = PetManifest(
        id: "yuezheng-ling",
        displayName: "乐正绫",
        spriteVersionNumber: 2,
        spritesheetPath: "spritesheet.webp",
        extraSpritesheetPath: "extra-actions.webp",
        extraActions: extraActions
    )
    let dummyDir = URL(fileURLWithPath: "/tmp/pet-test")
    let pkg = PetPackage(
        manifest: manifest,
        directoryURL: dummyDir,
        spritesheetURL: dummyDir.appendingPathComponent("spritesheet.webp"),
        extraSpritesheetURL: dummyDir.appendingPathComponent("extra-actions.webp"),
        source: .bundled
    )

    let autoSeq0 = PetRestReminderScheduler.resolveAggressiveAction(configuredAction: "auto", style: .random, sequence: 0, pet: pkg)
    check(autoSeq0.choice.actionId == "rest-reminder-tsundere" && autoSeq0.tone == .restTsundere, "random seq 0 should resolve tsundere rest action")
    let autoSeq1 = PetRestReminderScheduler.resolveAggressiveAction(configuredAction: "auto", style: .random, sequence: 1, pet: pkg)
    check(autoSeq1.choice.actionId == "rest-reminder" && autoSeq1.tone == .rest, "random seq 1 should resolve gentle rest action")
    let explicitGuitar = PetRestReminderScheduler.resolveAggressiveAction(configuredAction: "play-guitar", style: .gentle, sequence: 0, pet: pkg)
    check(explicitGuitar.choice.actionId == "play-guitar", "explicit extra action should be honored")
    let dockedRejected = PetRestReminderScheduler.resolveAggressiveAction(configuredAction: "edge-cling-right", style: .tsundere, sequence: 0, pet: pkg)
    check(dockedRejected.choice.actionId == "rest-reminder-tsundere", "docked action must not be picked for center stage")
    let stdJump = PetRestReminderScheduler.resolveAggressiveAction(configuredAction: "jumping", style: .gentle, sequence: 0, pet: pkg)
    check(stdJump.choice == .standard(.jumping), "standard state action should be honored")
    let nilFallback = PetRestReminderScheduler.resolveAggressiveAction(configuredAction: "unknown-id", style: .gentle, sequence: 0, pet: nil)
    check(nilFallback.choice == .standard(.waving), "missing pet/action should fall back to waving")

    // Full choreography starting from right-edge docked
    var choreo = PetCenterStageChoreographer(autoReturnDelay: 2.0)
    let rightEdgeOrigin = CGPoint(x: 1410, y: 260)
    choreo.begin(
        originAnchor: rightEdgeOrigin,
        originDockedEdge: .right,
        targetAnchor: layout.petTargetAnchor,
        heroScale: layout.heroScale,
        breakDurationSeconds: 5.0,
        isPreview: false
    )
    check(choreo.phase == .detaching && choreo.needsHighFrameRate, "right-docked pet must begin by detaching")

    var sawDetachJump = false
    var sawRunLeft = false
    var sawFinalLeap = false
    var arrived = false
    for _ in 0..<240 {
        let out = choreo.step(dt: 1.0 / 60.0)
        if out.phase == .detaching && out.motionSprite == .jumping { sawDetachJump = true }
        if out.phase == .entering && out.motionSprite == .runningLeft { sawRunLeft = true }
        if out.phase == .entering && out.motionSprite == .jumping { sawFinalLeap = true }
        if out.didJustArriveAtCenter {
            arrived = true
            check(out.phase == .presenting, "arrival tick must enter presenting phase")
            check(out.motionSprite == nil, "presenting phase should hand sprite control to configured reminder action")
            check(abs(out.anchor.x - layout.petTargetAnchor.x) < 0.5 && abs(out.anchor.y - layout.petTargetAnchor.y) < 0.5, "arrival anchor mismatch")
            check(abs(out.scale - layout.heroScale) < 0.01, "arrival scale should equal heroScale")
            break
        }
    }
    check(sawDetachJump && sawRunLeft && sawFinalLeap && arrived, "choreography must execute detach jump -> sprint left -> center leap -> arrival")
    check(!choreo.needsHighFrameRate && choreo.isShowingPopup, "presenting phase should drop to normal framerate while showing popup")

    // Countdown, pause, extend, and completion
    _ = choreo.step(dt: 1.5)
    check(abs(choreo.breakRemainingSeconds - 3.5) < 0.05, "countdown should advance by dt")
    choreo.togglePause()
    _ = choreo.step(dt: 1.0)
    check(abs(choreo.breakRemainingSeconds - 3.5) < 0.05 && choreo.isPaused, "paused countdown must not advance")
    choreo.togglePause()
    choreo.extendBreak(bySeconds: 2.0)
    check(abs(choreo.breakRemainingSeconds - 5.5) < 0.05 && choreo.breakTotalSeconds >= 5.5, "extendBreak should add seconds cleanly")
    choreo.setBreakDuration(seconds: 2.0)
    check(abs(choreo.breakRemainingSeconds - 2.0) < 0.01, "setBreakDuration should reset countdown live")

    let completeOut = choreo.step(dt: 0.25)
    check(!completeOut.didJustCompleteBreak, "should still be presenting after 0.25s")
    var completed = false
    for _ in 0..<20 {
        let out = choreo.step(dt: 0.15)
        if out.didJustCompleteBreak {
            completed = true
            check(out.isCompleted && out.phase == .completed, "break hitting 0 should transition to completed")
            break
        }
    }
    check(completed, "break countdown must reach completion")

    // Auto-return back to exact original docked edge & coordinates
    var beganReturn = false
    var finishedReturn = false
    var sawRunRight = false
    for _ in 0..<300 {
        let out = choreo.step(dt: 1.0 / 60.0)
        if out.didJustBeginReturn { beganReturn = true }
        if out.phase == .returning && out.motionSprite == .runningRight { sawRunRight = true }
        if out.didJustFinishReturn {
            finishedReturn = true
            check(out.phase == .idle && abs(out.scale - 1.0) < 0.01, "finished return must restore idle and 1.0 scale")
            check(abs(out.anchor.x - rightEdgeOrigin.x) < 0.5 && abs(out.anchor.y - rightEdgeOrigin.y) < 0.5, "finished return must land on originAnchor")
            check(choreo.originDockedEdge == .right, "originDockedEdge must be preserved for re-docking")
            break
        }
    }
    check(beganReturn && sawRunRight && finishedReturn, "completed break must auto-return smoothly to right edge")

    // Re-trigger while returning preserves original home spot & snooze records cleanly
    choreo.begin(originAnchor: CGPoint(x: 200, y: 120), originDockedEdge: .left, targetAnchor: layout.petTargetAnchor, breakDurationSeconds: 10, isPreview: true)
    _ = choreo.step(dt: 0.2)
    choreo.beginReturn(snoozeMinutes: 5)
    check(choreo.phase == .returning && choreo.snoozeMinutesOnReturn == 5, "beginReturn(snoozeMinutes:) should start returning with snooze recorded")
    _ = choreo.step(dt: 0.15)
    choreo.begin(originAnchor: CGPoint(x: 999, y: 999), originDockedEdge: .none, targetAnchor: layout.petTargetAnchor, breakDurationSeconds: 10, isPreview: true)
    check(choreo.phase == .entering && choreo.originAnchor == CGPoint(x: 200, y: 120) && choreo.originDockedEdge == .left, "re-trigger mid-return must preserve original home anchor & docked edge")

    // PetStateController center-stage override priority & continuous looping
    var stateCtrl = PetStateController()
    stateCtrl.availableExtraActions = extraActions
    stateCtrl.dockedEdge = .right
    stateCtrl.lookDirectionIndex = 4
    stateCtrl.setCenterStageStandard(.jumping, liftProgress: 0.8)
    let f1 = stateCtrl.step(dt: 0.05, now: 1.0, supportsLookDirections: true)
    check(f1.state == .jumping && !f1.isLooking && f1.dockedEdge == .none && abs(f1.jumpLiftProgress - 0.8) < 0.01, "center stage must override dockedEdge/gaze and honor liftProgress")
    // Advance well past 1 full jumping cycle to confirm continuous looping
    let f2 = stateCtrl.step(dt: 1.5, now: 2.5, supportsLookDirections: true)
    check(f2.state == .jumping && stateCtrl.isCenterStageActive, "center stage clip must loop continuously")
    stateCtrl.clearCenterStage()
    let f3 = stateCtrl.step(dt: 0.05, now: 2.55, supportsLookDirections: true)
    check(f3.extraActionId == "edge-cling-right" && f3.dockedEdge == .right, "clearing center stage must restore underlying edge-dock state")
}

runTest("ClipperConfig scratchpad URL and Library deep-link fragments") {
    let cfg = ClipperConfig(workspaceCheckout: "/tmp/siling", libraryRoot: "/tmp/siling/Data", port: 3081)
    check(cfg.scratchpadViewURL.absoluteString == "http://127.0.0.1:3081/?view=scratchpad", "scratchpadViewURL mismatch")
    check(ClipperConfig.scratchpadSectionFragment == "#section=scratchpad", "scratchpadSectionFragment mismatch")
    check(ClipperConfig.scratchpadWorkspaceFragment() == "#workspace=library&section=scratchpad", "default scratchpad fragment mismatch")
    check(ClipperConfig.scratchpadWorkspaceFragment(pageId: "sp-abc123") == "#workspace=library&section=scratchpad&page=sp-abc123", "page scratchpad fragment mismatch")
    check(ClipperConfig.libraryNoteFragment(target: "notes", docId: "专题笔记/测试.md").hasPrefix("#workspace=library&section=notes&doc="), "notes deep link mismatch")
    check(ClipperConfig.libraryNoteFragment(target: "journal", docId: "") == "#workspace=library&section=journal", "journal deep link mismatch")
}

runTest("QuickCalculatorEngine evaluates arithmetic, precedence, symbols, percentages, functions, and bases accurately") {
    // Basic arithmetic & precedence
    let r1 = QuickCalculatorEngine.evaluate("1 + 2 * 3")
    check(r1?.rawValue == "7" && r1?.formattedValue == "7", "expected 1 + 2 * 3 = 7, got \(String(describing: r1))")

    let r2 = QuickCalculatorEngine.evaluate("(1 + 2) * 3")
    check(r2?.rawValue == "9", "expected (1 + 2) * 3 = 9")

    let r3 = QuickCalculatorEngine.evaluate("5 / 2")
    check(r3?.rawValue == "2.5", "expected floating division 5/2 = 2.5, got \(String(describing: r3))")

    // Floating-point noise cleanup
    let fp1 = QuickCalculatorEngine.evaluate("0.1 + 0.2")
    check(fp1?.rawValue == "0.3" && fp1?.formattedValue == "0.3", "0.1 + 0.2 should clean IEEE noise to 0.3, got \(String(describing: fp1?.rawValue))")

    let fp2 = QuickCalculatorEngine.evaluate("0.1 + 0.2 + 0.7")
    check(fp2?.rawValue == "1", "0.1 + 0.2 + 0.7 should snap to exact 1, got \(String(describing: fp2?.rawValue))")

    // Thousands formatting & thousands-separated input
    let big = QuickCalculatorEngine.evaluate("1,234 * 1,000")
    check(big?.rawValue == "1234000" && big?.formattedValue == "1,234,000", "thousands grouping mismatch: \(String(describing: big))")
    check(big?.equationText == "1,234 × 1,000 = 1234000", "equation formatting mismatch: \(String(describing: big?.equationText))")

    // Full-width / Chinese symbols & leading/trailing equals
    let fw = QuickCalculatorEngine.evaluate("（128 × 64）÷ 2 ＝")
    check(fw?.rawValue == "4096" && fw?.formattedValue == "4,096", "full-width expression failed: \(String(describing: fw))")

    let eqLead = QuickCalculatorEngine.evaluate("=42")
    check(eqLead?.rawValue == "42", "leading = should evaluate constant number")

    // Exponentiation (right-associative) & unary minus precedence
    check(QuickCalculatorEngine.evaluate("2^3^2")?.rawValue == "512", "2^3^2 must be 512")
    check(QuickCalculatorEngine.evaluate("2**10")?.rawValue == "1024", "2**10 must be 1024")
    check(QuickCalculatorEngine.evaluate("-2^2")?.rawValue == "-4", "-2^2 must be -4")
    check(QuickCalculatorEngine.evaluate("(-2)^2")?.rawValue == "4", "(-2)^2 must be 4")
    check(QuickCalculatorEngine.evaluate("2^-3")?.rawValue == "0.125", "2^-3 must be 0.125")

    // Percentages & modulo disambiguation
    check(QuickCalculatorEngine.evaluate("50%")?.rawValue == "0.5", "50% must be 0.5")
    check(QuickCalculatorEngine.evaluate("100 + 20%")?.rawValue == "120", "100 + 20% must be 120")
    check(QuickCalculatorEngine.evaluate("200 - 15%")?.rawValue == "170", "200 - 15% must be 170")
    check(QuickCalculatorEngine.evaluate("50% + 25%")?.rawValue == "0.75", "50% + 25% must be 0.75")
    check(QuickCalculatorEngine.evaluate("200 * 15%")?.rawValue == "30", "200 * 15% must be 30")
    check(QuickCalculatorEngine.evaluate("10 % 3")?.rawValue == "1", "10 % 3 must be modulo 1")
    check(QuickCalculatorEngine.evaluate("10 mod 3")?.rawValue == "1", "10 mod 3 must be 1")

    // Implicit multiplication, factorial, sqrt symbol, auto-closed parens
    check(QuickCalculatorEngine.evaluate("2(3 + 4)")?.rawValue == "14", "2(3+4) must be 14")
    check(QuickCalculatorEngine.evaluate("(1+2)(3+4)")?.rawValue == "21", "(1+2)(3+4) must be 21")
    check(QuickCalculatorEngine.evaluate("5!")?.rawValue == "120", "5! must be 120")
    check(QuickCalculatorEngine.evaluate("0!")?.rawValue == "1", "0! must be 1")
    check(QuickCalculatorEngine.evaluate("√16 + √9")?.rawValue == "7", "√16 + √9 must be 7")
    let autoClose = QuickCalculatorEngine.evaluate("sqrt(144")
    check(autoClose?.rawValue == "12" && autoClose?.expression == "sqrt(144)", "auto-closed sqrt(144 failed: \(String(describing: autoClose))")

    // Trig, degrees, logs, multi-arg functions (comma must not collapse into thousands)
    check(QuickCalculatorEngine.evaluate("sin(30°)")?.rawValue == "0.5", "sin(30°) must be 0.5")
    check(QuickCalculatorEngine.evaluate("sin(30deg)")?.rawValue == "0.5", "sin(30deg) must be 0.5")
    check(QuickCalculatorEngine.evaluate("cos(90°)")?.rawValue == "0", "cos(90°) must snap to 0")
    check(QuickCalculatorEngine.evaluate("tan(90°)") == nil, "tan(90°) must be undefined")
    check(QuickCalculatorEngine.evaluate("log10(1000)")?.rawValue == "3", "log10(1000) must be 3")
    check(QuickCalculatorEngine.evaluate("log2(1024)")?.rawValue == "10", "log2(1024) must be 10")
    check(QuickCalculatorEngine.evaluate("max(1,234)")?.rawValue == "234", "max(1,234) must parse as two args inside function")
    check(QuickCalculatorEngine.evaluate("avg(10, 20, 30)")?.rawValue == "20", "avg(10, 20, 30) must be 20")
    check(QuickCalculatorEngine.evaluate("round(3.14159, 2)")?.rawValue == "3.14", "round(3.14159, 2) must be 3.14")

    // Base literals (hex / binary / octal)
    let hexRes = QuickCalculatorEngine.evaluate("0xFF")
    check(hexRes?.rawValue == "255" && (hexRes?.subtitleHint.contains("0xFF") ?? false), "0xFF failed: \(String(describing: hexRes))")
    check(QuickCalculatorEngine.evaluate("0b1010 + 0x10")?.rawValue == "26", "0b1010 + 0x10 must be 26")
    check(QuickCalculatorEngine.evaluate("0o755")?.rawValue == "493", "0o755 must be 493")

    // False-positive guards (must return nil so app/file/clipboard search isn't hijacked)
    check(QuickCalculatorEngine.evaluate("") == nil, "empty must be nil")
    check(QuickCalculatorEngine.evaluate("2026") == nil, "bare number must be nil")
    check(QuickCalculatorEngine.evaluate("-42") == nil, "bare negative number must be nil")
    check(QuickCalculatorEngine.evaluate("2026-12-15") == nil, "ISO date must be nil")
    check(QuickCalculatorEngine.evaluate("=2026-12-15")?.rawValue == "1999", "explicit = overrides ISO date guard")
    check(QuickCalculatorEngine.evaluate("e") == nil, "bare letter 'e' (e.g. EasyConnect) must be nil")
    check(QuickCalculatorEngine.evaluate("pi") == nil, "bare 'pi' without operator or = must be nil")
    check(QuickCalculatorEngine.evaluate("=pi")?.rawValue.hasPrefix("3.14159") == true, "=pi must evaluate")
    check(QuickCalculatorEngine.evaluate("12 +") == nil, "incomplete expression must be nil")
    check(QuickCalculatorEngine.evaluate("1 / 0") == nil, "division by zero must be nil")
    check(QuickCalculatorEngine.evaluate("sqrt(-4)") == nil, "sqrt of negative must be nil")
    check(QuickCalculatorEngine.evaluate("1.2.3") == nil, "version string must be nil")
    check(QuickCalculatorEngine.evaluate("2 3") == nil, "space-separated numbers must not implicitly multiply")
    check(QuickCalculatorEngine.evaluate("EasyConnect") == nil, "app name must be nil")
    check(QuickCalculatorEngine.evaluate("1Password") == nil, "alphanumeric app name must be nil")
}

runTest("HotKeyBinding validates, formats, sanitizes, and persists custom/unbound shortcuts in ClipperConfig") {
    let custom = HotKeyBinding.parse(from: ["key": "K", "modifiers": ["command", "shift", "option"]])
    check(custom == HotKeyBinding(key: "k", modifiers: ["option", "shift", "command"]), "expected normalized canonical modifiers")
    check(custom?.displayString == "⌥⇧⌘K", "expected macOS display string")
    check(custom?.canonicalCombo == "option+shift+command+k", "expected canonical combo")

    // Bare function keys allowed, bare printable keys rejected, reserved Cmd-only combos rejected
    check(HotKeyBinding.parse(from: ["key": "f8", "modifiers": [String]()])?.displayString == "F8", "bare F8 allowed")
    check(HotKeyBinding.parse(from: ["key": "x", "modifiers": [String]()]) == nil, "bare X must be rejected")
    check(HotKeyBinding.parse(from: ["key": "q", "modifiers": ["command"]]) == nil, "reserved Cmd+Q must be rejected")
    check(HotKeyBinding.parse(from: ["key": "c", "modifiers": ["command"]]) == nil, "reserved Cmd+C must be rejected")
    check(HotKeyBinding.parse(from: ["key": "x", "modifiers": ["command"]]) == nil, "reserved Cmd+X must be rejected")
    check(HotKeyBinding.parse(from: ["disabled": true])?.disabled == true, "disabled binding allowed")
    check(HotKeyBinding.parse(from: NSNull())?.disabled == true, "null parses to unbound")

    let sanitized = HotKeyBinding.sanitizeMap([
        "summonWorkbench": ["disabled": true],
        "clipSelection": ["key": "j", "modifiers": ["control", "option"]],
        "unknownAction": ["key": "k", "modifiers": ["option"]],
        "toggleLauncher": ["key": "q", "modifiers": ["command"]],
    ])
    check(sanitized.count == 2, "expected only valid known overrides")
    check(sanitized["summonWorkbench"]?.disabled == true, "expected summonWorkbench unbound")
    check(sanitized["clipSelection"]?.displayString == "⌃⌥J", "expected custom clipSelection")

    let tmpDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("hotkey-cfg-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let cfgFile = tmpDir.appendingPathComponent("siling.json")

    let cfg = ClipperConfig(workspaceCheckout: tmpDir.path, libraryRoot: tmpDir.path, hotkeyBindings: sanitized)
    try cfg.save(to: cfgFile)
    let loaded = ClipperConfig.loadSavedConfig(from: cfgFile)
    check(loaded?.resolvedHotKeyBinding(for: .summonWorkbench).disabled == true, "unbound override must round-trip")
    check(loaded?.resolvedHotKeyBinding(for: .clipSelection).displayString == "⌃⌥J", "custom binding must round-trip")
    check(loaded?.resolvedHotKeyBinding(for: .toggleLauncher).displayString == "⌥Space", "missing override falls back to default")
    check(loaded?.hotKeyHint(for: .summonWorkbench) == "", "unbound hint must be empty")
    check(loaded?.hotKeyHint(for: .clipSelection) == "⌃⌥J", "custom hint must reflect binding")
}

print("Swift SilingCore tests: \(passed) passed, \(failed) failed")
exit(failed == 0 ? 0 : 1)
