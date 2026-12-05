import AppKit
import ApplicationServices
import QuickClipCore

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var config: ClipperConfig!
    private var boundDshPid: pid_t?
    private var client: DshClient!
    private var panelController: FloatingClipController!
    private var hotKeyManager: HotKeyManager!
    private let toast = ToastHUD()
    private var statusItem: NSStatusItem!

    private var watchdogTimer: Timer?
    private var missedHealthChecks = 0
    private var everObservedWorkspaceAlive = false
    private let launchDate = Date()

    private var statusInfoItem: NSMenuItem!
    private var openWebModeItem: NSMenuItem!
    private var openPanelModeItem: NSMenuItem!
    private var hotkeysMenuItem: NSMenuItem!
    private var followDshMenuItem: NSMenuItem!
    private var onTopMenuItem: NSMenuItem!
    private var permissionMenuItem: NSMenuItem!
    private var port3081Item: NSMenuItem!
    private var port3082Item: NSMenuItem!

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        terminateDuplicateInstances()

        let discovered = ClipperConfig.discover()
        let parsed = ClipperConfig.parseCLIArgs(CommandLine.arguments, base: discovered)
        config = parsed.config
        boundDshPid = parsed.dshPid ?? config.discoverDshPid()

        client = DshClient(config: config)
        panelController = FloatingClipController(client: client)
        hotKeyManager = HotKeyManager(
            thresholdMs: config.doubleTapThresholdMs,
            onStatusChange: { [weak self] active, desc in
                self?.logDiagnostic("hotkey status: active=\(active) (\(desc))")
                DispatchQueue.main.async {
                    self?.refreshMenuStates()
                    if active {
                        self?.toast.show("✓ 随手剪藏已就绪（⌥C 收集 · ⌥X / ⌘X×2 唤出）")
                    }
                }
            },
            onAction: { [weak self] action in
                self?.handleHotKey(action)
            }
        )

        setupStatusBar()
        if config.hotkeysEnabled {
            hotKeyManager.start()
        }
        refreshMenuStates()
        startLifecycleWatchdog()

        logDiagnostic("launched pid=\(ProcessInfo.processInfo.processIdentifier) port=\(config.port) boundDshPid=\(boundDshPid ?? 0) trusted=\(AXIsProcessTrusted()) tapActive=\(hotKeyManager.isTapActive) carbonActive=\(hotKeyManager.isCarbonActive)")
        if config.hotkeysEnabled {
            let readyMsg = AXIsProcessTrusted()
                ? "✓ 随手剪藏已就绪（⌥C 收集划词 · ⌥X 唤出工作台）"
                : "✓ 随手剪藏已启动（⌥X 唤出 · ⌥V 收剪贴板；⌥C 划词需勾选辅助功能）"
            toast.show(readyMsg, duration: 3.0)
        }

        // Silently flush any offline queued clips if DSH is already reachable
        Task { [weak self] in
            guard let self else { return }
            if await self.client.isServerReachable() {
                self.everObservedWorkspaceAlive = true
                let flushed = await self.client.flushOfflineQueue()
                if flushed > 0 {
                    self.toast.show("已同步 \(flushed) 条离线剪藏片段")
                }
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        watchdogTimer?.invalidate()
        hotKeyManager?.stop()
    }

    /// Ensures only a single LibraryQuickClip menu bar helper stays active when launch.py restarts.
    private func terminateDuplicateInstances() {
        guard let bundleId = Bundle.main.bundleIdentifier else { return }
        let myPid = ProcessInfo.processInfo.processIdentifier
        for app in NSRunningApplication.runningApplications(withBundleIdentifier: bundleId) {
            if app.processIdentifier != myPid {
                app.terminate()
            }
        }
    }

    // MARK: - Lifecycle Binding (Follow DeepSeek Harness)

    private func startLifecycleWatchdog() {
        watchdogTimer?.invalidate()
        watchdogTimer = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) { [weak self] _ in
            self?.checkWorkspaceLifecycle()
        }
    }

    private func checkWorkspaceLifecycle() {
        guard config.followDshLifecycle else {
            missedHealthChecks = 0
            return
        }

        let pidToCheck = boundDshPid ?? config.discoverDshPid()
        if let pid = pidToCheck {
            boundDshPid = pid
        }

        let portAlive = client.isPortListening()
        let pidAlive = pidToCheck.map { DshClient.isProcessAlive($0) } ?? false
        let workspaceAlive = portAlive || pidAlive

        if workspaceAlive {
            everObservedWorkspaceAlive = true
            missedHealthChecks = 0
            return
        }

        // Allow a short grace period right after launch before auto-exiting if DSH is still booting
        if !everObservedWorkspaceAlive && Date().timeIntervalSince(launchDate) < 15.0 {
            return
        }

        missedHealthChecks += 1
        if missedHealthChecks >= 2 {
            NSApp.terminate(nil)
        }
    }

    // MARK: - Status Bar Menu

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem.button {
            if let img = NSImage(systemSymbolName: "scissors", accessibilityDescription: "随手剪藏") {
                img.isTemplate = true
                button.image = img
            } else {
                button.title = "剪藏"
            }
            button.toolTip = "Library 随手剪藏（⌥C 静默收集划词 · ⌥X 唤出 Web 工作台 · ⌥V 收剪贴板）"
        }

        let menu = NSMenu()

        statusInfoItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        statusInfoItem.isEnabled = false
        menu.addItem(statusInfoItem)

        menu.addItem(.separator())

        let summonItem = NSMenuItem(title: "唤出 Web 工作台 · 随手剪藏（⌥X）", action: #selector(summonWorkbenchAction), keyEquivalent: "")
        summonItem.target = self
        menu.addItem(summonItem)

        let clipSelItem = NSMenuItem(title: "静默收集当前划词（⌥C）", action: #selector(clipSelectionAction), keyEquivalent: "")
        clipSelItem.target = self
        menu.addItem(clipSelItem)

        let clipBoardItem = NSMenuItem(title: "收集当前剪贴板内容（⌥V，免权限）", action: #selector(clipClipboardAction), keyEquivalent: "")
        clipBoardItem.target = self
        menu.addItem(clipBoardItem)

        menu.addItem(.separator())

        let modeMenu = NSMenu(title: "唤出方式")
        openWebModeItem = NSMenuItem(title: "默认浏览器 Web 工作台（复用已有标签页）", action: #selector(selectWebMode), keyEquivalent: "")
        openWebModeItem.target = self
        modeMenu.addItem(openWebModeItem)
        openPanelModeItem = NSMenuItem(title: "独立轻量悬浮窗（可跨全屏）", action: #selector(selectPanelMode), keyEquivalent: "")
        openPanelModeItem.target = self
        modeMenu.addItem(openPanelModeItem)

        let modeRoot = NSMenuItem(title: "唤出方式", action: nil, keyEquivalent: "")
        modeRoot.submenu = modeMenu
        menu.addItem(modeRoot)

        hotkeysMenuItem = NSMenuItem(title: "启用全局快捷键（⌥C 收集 · ⌥X 唤出 · ⌥V 收剪贴板）", action: #selector(toggleHotkeys), keyEquivalent: "")
        hotkeysMenuItem.target = self
        menu.addItem(hotkeysMenuItem)

        followDshMenuItem = NSMenuItem(title: "跟随 DeepSeek Harness 退出（关闭工作台自动退出）", action: #selector(toggleFollowDsh), keyEquivalent: "")
        followDshMenuItem.target = self
        menu.addItem(followDshMenuItem)

        onTopMenuItem = NSMenuItem(title: "独立悬浮窗置顶显示", action: #selector(toggleAlwaysOnTop), keyEquivalent: "")
        onTopMenuItem.target = self
        menu.addItem(onTopMenuItem)

        menu.addItem(.separator())

        let portMenu = NSMenu(title: "连接工作台端口")
        port3081Item = NSMenuItem(title: "3081（主工作台）", action: #selector(selectPort3081), keyEquivalent: "")
        port3081Item.target = self
        portMenu.addItem(port3081Item)
        port3082Item = NSMenuItem(title: "3082（工作树工作台）", action: #selector(selectPort3082), keyEquivalent: "")
        port3082Item.target = self
        portMenu.addItem(port3082Item)

        let portRoot = NSMenuItem(title: "连接工作台端口", action: nil, keyEquivalent: "")
        portRoot.submenu = portMenu
        menu.addItem(portRoot)

        let openPanelNowItem = NSMenuItem(title: "临时打开独立悬浮窗", action: #selector(openFloatingPanelAction), keyEquivalent: "")
        openPanelNowItem.target = self
        menu.addItem(openPanelNowItem)

        menu.addItem(.separator())

        permissionMenuItem = NSMenuItem(title: "辅助功能权限检查…", action: #selector(requestAccessibilityPermission), keyEquivalent: "")
        permissionMenuItem.target = self
        menu.addItem(permissionMenuItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "退出 Library 随手剪藏", action: #selector(quitAction), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        menu.delegate = self
        statusItem.menu = menu
    }

    private func logDiagnostic(_ message: String) {
        let logURL = URL(fileURLWithPath: config.libraryRoot)
            .appendingPathComponent("data/runtime/clips/quickclip.log")
        try? FileManager.default.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let line = "[\(ISO8601DateFormatter().string(from: Date()))] \(message)\n"
        if let data = line.data(using: .utf8) {
            if FileManager.default.fileExists(atPath: logURL.path),
               let handle = try? FileHandle(forWritingTo: logURL) {
                defer { try? handle.close() }
                _ = try? handle.seekToEnd()
                try? handle.write(contentsOf: data)
            } else {
                try? data.write(to: logURL)
            }
        }
    }

    private func refreshMenuStates() {
        let modeDesc = config.followDshLifecycle ? "跟随工作台退出" : "独立常驻"
        statusInfoItem.title = "已绑定 127.0.0.1:\(config.port) · \(modeDesc)"
        openWebModeItem.state = config.openMode == "web" ? .on : .off
        openPanelModeItem.state = config.openMode == "panel" ? .on : .off
        hotkeysMenuItem.state = config.hotkeysEnabled ? .on : .off
        followDshMenuItem.state = config.followDshLifecycle ? .on : .off
        onTopMenuItem.state = config.alwaysOnTop ? .on : .off
        port3081Item.state = config.port == 3081 ? .on : .off
        port3082Item.state = config.port == 3082 ? .on : .off

        let trusted = AXIsProcessTrusted()
        if let button = statusItem?.button {
            button.title = (config.hotkeysEnabled && !trusted) ? "!" : ""
        }
        permissionMenuItem.title = trusted
            ? "辅助功能权限：已授权 ✓（⌥C 划词可用）"
            : "打开「辅助功能」设置勾选 LibraryQuickClip（解锁 ⌥C 自动划词）↗"
    }

    private func persistConfig() {
        client.updateConfig(config)
        try? config.save()
        refreshMenuStates()
    }

    // MARK: - Double-Tap HotKey Flow

    private func handleHotKey(_ action: HotKeyAction) {
        switch action {
        case .clipSelection:
            captureSelectionAndSend()
        case .summonWorkbench:
            summonWorkbench()
        case .clipClipboard:
            captureClipboardNow()
        }
    }

    private func captureSelectionAndSend() {
        let (_, sourceCtx) = SourceDetector.captureFrontmost()
        guard AXIsProcessTrusted() else {
            toast.show("⌥C 自动划词需在「系统设置 → 辅助功能」重新勾选 LibraryQuickClip（或先 ⌘C 再按 ⌥V）", duration: 3.4)
            promptAccessibilityIfNeeded()
            return
        }
        SelectionCapturer.captureCurrentSelection(sourceMeta: sourceCtx) { [weak self] payload in
            guard let self else { return }
            guard var captured = payload else {
                self.toast.show("未检测到划词选区（若已复制可按 ⌥V 收剪贴板）")
                return
            }
            DispatchQueue.global(qos: .userInitiated).async {
                let url = SourceDetector.fetchBrowserURL(bundleId: captured.bundleId)
                if !url.isEmpty {
                    captured.url = url
                }
                self.deliverClip(captured)
            }
        }
    }

    private func captureClipboardNow() {
        let (_, sourceCtx) = SourceDetector.captureFrontmost()
        guard var captured = SelectionCapturer.captureCurrentClipboard(sourceMeta: sourceCtx) else {
            toast.show("当前剪贴板为空")
            return
        }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            let url = SourceDetector.fetchBrowserURL(bundleId: captured.bundleId)
            if !url.isEmpty {
                captured.url = url
            }
            self.deliverClip(captured)
        }
    }

    private func deliverClip(_ payload: CapturedClipPayload) {
        Task { [weak self] in
            guard let self else { return }
            do {
                let res = try await self.client.addClip(payload)
                let featureText = Self.formatFeatures(res.features)
                let suffix = featureText.isEmpty ? "" : " · \(featureText)"
                await MainActor.run {
                    self.panelController.notifyClipUpdated()
                    self.toast.show("✓ 已收 #\(res.count) · \(res.label)\(suffix)")
                }
            } catch DshClientError.disabled {
                await MainActor.run {
                    self.toast.show("随手剪藏当前处于关闭状态，请在工作台开启", duration: 2.4)
                }
            } catch {
                try? self.client.enqueueOffline(payload)
                await MainActor.run {
                    self.toast.show("工作台未响应，片段已安全暂存在本地队列", duration: 2.4)
                }
                if !self.config.followDshLifecycle && self.config.autoStartWorkspace {
                    if (try? await self.client.ensureWorkspaceRunning()) != nil {
                        let sent = await self.client.flushOfflineQueue()
                        await MainActor.run {
                            self.panelController.notifyClipUpdated()
                            if sent > 0 {
                                self.toast.show("✓ 工作台已就绪，已同步 \(sent) 条片段")
                            }
                        }
                    }
                }
            }
        }
    }

    /// Summons either the full Web Library Workspace in the default browser (default, reusing
    /// any already-open `127.0.0.1:<port>` tab) or the optional compact floating NSPanel.
    private func summonWorkbench() {
        if config.openMode == "panel" {
            let (frontApp, _) = SourceDetector.captureFrontmost()
            panelController.toggle(returningFocusTo: frontApp)
            return
        }

        let port = config.port
        Task { [weak self] in
            guard let self else { return }
            // Notify any already-open Web Workspace tab to switch straight to 随手剪藏 & focus input
            await self.client.notifyFocusClipTab()
            _ = await self.client.flushOfflineQueue()

            let focusedExisting = await Task.detached(priority: .userInitiated) {
                SourceDetector.focusExistingWorkspaceTab(port: port)
            }.value

            if focusedExisting {
                return
            }

            if let loginURL = self.config.discoverLoginURL() {
                let targetURL = self.config.webClipSectionURL(loginURL: loginURL)
                _ = await MainActor.run {
                    NSWorkspace.shared.open(targetURL)
                }
                return
            }

            if !self.config.followDshLifecycle && self.config.autoStartWorkspace {
                if (try? await self.client.ensureWorkspaceRunning()) != nil,
                   let loginURL = self.config.discoverLoginURL() {
                    let targetURL = self.config.webClipSectionURL(loginURL: loginURL)
                    _ = await MainActor.run {
                        NSWorkspace.shared.open(targetURL)
                    }
                    return
                }
            }

            self.toast.show("未检测到运行中的工作台（127.0.0.1:\(port)）", duration: 2.4)
        }
    }

    private static func formatFeatures(_ features: [String]) -> String {
        let map: [String: String] = [
            "table": "含表格",
            "code": "含代码",
            "math": "含公式",
        ]
        return features.compactMap { map[$0] }.prefix(2).joined(separator: "/")
    }

    private func promptAccessibilityIfNeeded() {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
    }

    // MARK: - Menu Actions

    @objc private func summonWorkbenchAction() {
        summonWorkbench()
    }

    @objc private func clipSelectionAction() {
        captureSelectionAndSend()
    }

    @objc private func clipClipboardAction() {
        captureClipboardNow()
    }

    @objc private func selectWebMode() {
        config.openMode = "web"
        persistConfig()
        toast.show("已切换：按 ⌥X 唤出默认浏览器 Web 工作台")
    }

    @objc private func selectPanelMode() {
        config.openMode = "panel"
        persistConfig()
        toast.show("已切换：按 ⌥X 唤出独立悬浮窗")
    }

    @objc private func openFloatingPanelAction() {
        let (frontApp, _) = SourceDetector.captureFrontmost()
        panelController.show(returningFocusTo: frontApp)
    }

    @objc private func toggleHotkeys() {
        config.hotkeysEnabled.toggle()
        if config.hotkeysEnabled {
            hotKeyManager.start()
            toast.show("已启用全局快捷键（⌥C 收集 · ⌥X 唤出 · ⌥V 收剪贴板）")
        } else {
            hotKeyManager.stop()
            toast.show("已暂停全局快捷键")
        }
        persistConfig()
    }

    @objc private func toggleFollowDsh() {
        config.followDshLifecycle.toggle()
        config.autoStartWorkspace = !config.followDshLifecycle
        missedHealthChecks = 0
        persistConfig()
        toast.show(config.followDshLifecycle ? "已开启：关闭 DeepSeek Harness 时自动退出" : "已切换为独立常驻模式")
    }

    @objc private func toggleAlwaysOnTop() {
        config.alwaysOnTop.toggle()
        panelController.applyAlwaysOnTop(config.alwaysOnTop)
        persistConfig()
    }

    @objc private func selectPort3081() {
        config.port = 3081
        boundDshPid = config.discoverDshPid()
        missedHealthChecks = 0
        persistConfig()
        panelController.reload()
        toast.show("已切换至主工作台端口 3081")
    }

    @objc private func selectPort3082() {
        config.port = 3082
        boundDshPid = config.discoverDshPid()
        missedHealthChecks = 0
        persistConfig()
        panelController.reload()
        toast.show("已切换至工作树端口 3082")
    }

    @objc private func requestAccessibilityPermission() {
        if AXIsProcessTrusted() {
            if config.hotkeysEnabled { hotKeyManager.installTapIfPossible() }
            refreshMenuStates()
            toast.show("辅助功能权限已授权 ✓（\(hotKeyManager.statusDescription)）")
        } else {
            promptAccessibilityIfNeeded()
            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
                NSWorkspace.shared.open(url)
            }
        }
    }

    @objc private func quitAction() {
        NSApp.terminate(nil)
    }
}

extension AppDelegate: NSMenuDelegate {
    func menuWillOpen(_ menu: NSMenu) {
        if config.hotkeysEnabled && AXIsProcessTrusted() && !hotKeyManager.isTapActive {
            hotKeyManager.installTapIfPossible()
        }
        refreshMenuStates()
    }
}
