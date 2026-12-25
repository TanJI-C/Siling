import AppKit
import ApplicationServices
import SilingCore

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var config: ClipperConfig!
    private var boundDshPid: pid_t?
    private var client: DshClient!
    private var workspaceWindowController: WorkspaceWindowController!
    private var settingsWindowController: AppSettingsWindowController!
    private var panelController: FloatingClipController!
    private var quickChatController: QuickChatPanelController!
    private var quickNoteController: QuickNotePanelController!
    private var frecencyStore: FrecencyStore!
    private var appSearchIndex: AppSearchIndex!
    private var fileSearchEngine: FileSearchEngine!
    private var clipboardStore: ClipboardHistoryStore!
    private var clipboardMonitor: ClipboardHistoryMonitor!
    private var quickLauncherController: QuickLauncherPanelController!
    private var pinnedImageManager: PinnedImageManager!
    private var screenshotController: ScreenshotCaptureController!
    private var hotKeyManager: HotKeyManager!
    private let recorder = MeetingRecorder()
    private let loginItemManager = LoginItemManager()
    private var bridgeServer: RecorderBridgeServer?
    private var dockController: FloatingDockController!
    private let toast = ToastHUD()
    private var statusItem: NSStatusItem!
    private let diagnosticLogQueue = DispatchQueue(label: "com.siling.app.diagnostic-log", qos: .utility)

    private var launchedAsFollower = false
    private var skipStopBackendOnQuit = false
    private var isStoppingBackendForQuit = false

    private var watchdogTimer: Timer?
    private var dockRefreshTimer: Timer?
    private var mailBadgeTimer: Timer?
    private var missedHealthChecks = 0
    private var everObservedWorkspaceAlive = false
    private let launchDate = Date()
    private var activeNativeMeetingId: String = ""
    private var warnedSystemSilent = false
    private var mailUnreadCount: Int = 0
    private var latestUnreadMail: MailBadgeMessage?
    private var isMarkingMailRead = false
    private var lastKnownAccessibilityTrusted = false
    private var hasPromptedAccessibilityThisSession = false
    private var isAccessibilityAlertShowing = false
    private let clipOperationLock = NSLock()
    private var lastClipOperationTask: Task<Void, Never>?

    private var statusInfoItem: NSMenuItem!
    private var workspaceWindowMenuItem: NSMenuItem!
    private var dockToggleItem: NSMenuItem!
    private var petEnabledMenuItem: NSMenuItem!
    private var petFollowCursorMenuItem: NSMenuItem!
    private var petRoamMenuItem: NSMenuItem!
    private var petEdgeSnapMenuItem: NSMenuItem!
    private var petIdleActionsMenuItem: NSMenuItem!
    private var petRestReminderRootMenuItem: NSMenuItem!
    private var petRestReminderMenuItem: NSMenuItem!
    private var petRestIntervalMenuItems: [Int: NSMenuItem] = [:]
    private var petRestStyleMenuItems: [String: NSMenuItem] = [:]
    private var petRestModeMenuItems: [String: NSMenuItem] = [:]
    private var petRestBreakDurationMenuItems: [Int: NSMenuItem] = [:]
    private var petRestActionMenuItems: [String: NSMenuItem] = [:]
    private var recordMenuItem: NSMenuItem!
    private var mailMenuItem: NSMenuItem!
    private var mailNotifyMenuItem: NSMenuItem!
    private var openNativeModeItem: NSMenuItem!
    private var openWebModeItem: NSMenuItem!
    private var openPanelModeItem: NSMenuItem!
    private var hotkeysMenuItem: NSMenuItem!
    private var launcherEnabledMenuItem: NSMenuItem!
    private var screenshotHotkeysMenuItem: NSMenuItem!
    private var quickChatMenuItem: NSMenuItem!
    private var quickNoteMenuItem: NSMenuItem!
    private var launcherActionMenuItem: NSMenuItem!
    private var clipHistActionMenuItem: NSMenuItem!
    private var screenshotActionMenuItem: NSMenuItem!
    private var pinClipboardActionMenuItem: NSMenuItem!
    private var summonClipMenuItem: NSMenuItem!
    private var clipSelMenuItem: NSMenuItem!
    private var clipBoardMenuItem: NSMenuItem!
    private var clipboardHistoryMenuItem: NSMenuItem!
    private var followDshMenuItem: NSMenuItem!
    private var onTopMenuItem: NSMenuItem!
    private var permissionMenuItem: NSMenuItem!
    private var resetPermissionMenuItem: NSMenuItem!
    private var port3081Item: NSMenuItem!
    private var port3082Item: NSMenuItem!

    func applicationDidFinishLaunching(_ notification: Notification) {
        terminateDuplicateInstances()
        refreshDockIconFromBundle()

        let discovered = ClipperConfig.discover()
        let parsed = ClipperConfig.parseCLIArgs(CommandLine.arguments, base: discovered)
        config = parsed.config
        launchedAsFollower = parsed.explicitFollowerMode
        // Reconcile Launch-at-Login state with the actual LaunchAgent plist on disk.
        config.launchAtLogin = loginItemManager.isEnabled()
        if config.launchAtLogin {
            try? loginItemManager.setEnabled(
                true,
                appPath: LoginItemManager.preferredInstalledAppPath(),
                silent: config.launchAtLoginSilently
            )
        }
        // When launched directly by the user (Finder/Applications/Dock/Login Item),
        // Siling owns the backend lifecycle rather than exiting if DSH isn't running yet.
        if !launchedAsFollower && config.isNativeWindowMode {
            config.followDshLifecycle = false
        }
        boundDshPid = parsed.dshPid ?? config.discoverDshPid()
        lastKnownAccessibilityTrusted = AXIsProcessTrusted()

        client = DshClient(config: config)
        workspaceWindowController = WorkspaceWindowController(
            client: client,
            callbacks: WorkspaceWindowController.Callbacks(
                onVisibilityChanged: { [weak self] _ in
                    DispatchQueue.main.async {
                        self?.syncActivationPolicy()
                        self?.refreshMenuStates()
                    }
                },
                onToast: { [weak self] msg, dur in
                    DispatchQueue.main.async {
                        self?.toast.show(msg, duration: dur)
                    }
                },
                onOpenPreferences: { [weak self] in
                    DispatchQueue.main.async {
                        // Offline recovery screen fallback when local web workspace cannot load
                        self?.settingsWindowController.show()
                    }
                },
                onOpenLog: { [weak self] in
                    DispatchQueue.main.async {
                        self?.openLauncherLogAction()
                    }
                },
                onDiagnostic: { [weak self] msg in
                    self?.logDiagnostic(msg)
                }
            )
        )
        settingsWindowController = AppSettingsWindowController(
            callbacks: AppSettingsWindowController.Callbacks(
                getConfig: { [weak self] in
                    self?.config ?? ClipperConfig.discover()
                },
                applyPatch: { [weak self] patch in
                    _ = self?.applyAssistantConfigOnMain(patch)
                },
                onSelectPort: { [weak self] port in
                    if port == 3082 {
                        self?.selectPort3082()
                    } else {
                        self?.selectPort3081()
                    }
                },
                onRestartBackend: { [weak self] done in
                    self?.restartBackendServices(completion: done)
                },
                onStopBackend: { [weak self] done in
                    self?.stopBackendServicesManually(completion: done)
                },
                onOpenAccessibility: { [weak self] in
                    self?.requestAccessibilityPermission()
                },
                onResetAccessibility: { [weak self] in
                    self?.performResetAndReauthorizeAccessibility()
                },
                onOpenAudioSettings: { [weak self] in
                    self?.openAudioPrivacySettings()
                },
                onRevealApp: { [weak self] in
                    self?.revealAppInFinderAction()
                },
                onOpenLog: { [weak self] in
                    self?.openLauncherLogAction()
                },
                getClipboardCount: { [weak self] in
                    self?.clipboardStore?.count ?? 0
                },
                onOpenLauncher: { [weak self] in
                    self?.openQuickLauncher(tab: .all, source: .menu)
                },
                onOpenClipboardHistory: { [weak self] in
                    self?.openQuickLauncher(tab: .clipboard, source: .menu)
                },
                onClearClipboardHistory: { [weak self] in
                    self?.clearClipboardHistoryAction() ?? 0
                },
                onPreviewRestReminder: { [weak self] in
                    self?.previewPetRestReminderFromMenu()
                },
                onPreviewAggressiveRestReminder: { [weak self] in
                    self?.previewPetRestAggressiveFromMenu()
                },
                getAvailablePetActions: { [weak self] in
                    self?.availableRestActionOptions() ?? []
                }
            )
        )
        frecencyStore = FrecencyStore(fileURL: config.launcherFrecencyFileURL)
        appSearchIndex = AppSearchIndex()
        fileSearchEngine = FileSearchEngine(
            extraScopes: [URL(fileURLWithPath: config.libraryRoot, isDirectory: true)],
            frecency: frecencyStore
        )
        clipboardStore = ClipboardHistoryStore(
            storageDir: config.clipboardHistoryDirURL,
            maxItems: config.clipboardHistoryMaxItems,
            retentionDays: config.clipboardHistoryRetentionDays
        )
        clipboardMonitor = ClipboardHistoryMonitor(store: clipboardStore)
        quickLauncherController = QuickLauncherPanelController(
            appIndex: appSearchIndex,
            fileEngine: fileSearchEngine,
            clipboardStore: clipboardStore,
            frecency: frecencyStore,
            callbacks: QuickLauncherPanelController.Callbacks(
                getConfig: { [weak self] in
                    self?.config ?? ClipperConfig.discover()
                },
                isRecordingActive: { [weak self] in
                    self?.recorder.snapshot().state != .idle
                },
                onLaunchApp: { [weak self] app in
                    self?.launchIndexedApp(app)
                },
                onRevealInFinder: { path in
                    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
                },
                onOpenFile: { [weak self] file in
                    self?.openSearchedFile(file)
                },
                onSendFileToClip: { [weak self] file in
                    self?.sendFileToQuickClipFromLauncher(file)
                },
                onPasteClipboardItem: { [weak self] item, plainOnly, autoPaste, targetApp, targetWindow in
                    self?.pasteClipboardHistoryItem(
                        item,
                        plainTextOnly: plainOnly,
                        autoPaste: autoPaste,
                        targetApp: targetApp,
                        targetWindow: targetWindow
                    )
                },
                onSendClipboardToClip: { [weak self] item in
                    self?.sendClipboardItemToQuickClip(item)
                },
                onSendClipboardToQuickChat: { [weak self] item, targetApp in
                    self?.sendClipboardItemToQuickChat(item, targetApp: targetApp)
                },
                onPinClipboardItemImage: { [weak self] item in
                    self?.pinClipboardHistoryItemImage(item)
                },
                onExecuteQuickAction: { [weak self] actionId, queryText, targetApp in
                    self?.executeLauncherQuickAction(actionId, queryText: queryText, targetApp: targetApp)
                },
                onToast: { [weak self] msg, dur in
                    self?.toast.show(msg, duration: dur)
                }
            )
        )
        clipboardStore.onChange = { [weak self] in
            self?.quickLauncherController?.reloadIfVisible()
            self?.settingsWindowController?.syncFromConfig()
        }
        appSearchIndex.onUpdated = { [weak self] in
            self?.quickLauncherController?.reloadIfVisible()
        }
        appSearchIndex.refreshAsync()
        appSearchIndex.startLiveMonitoring()
        if config.clipboardHistoryEnabled {
            clipboardMonitor.start()
        }
        panelController = FloatingClipController(client: client)
        quickChatController = QuickChatPanelController(
            client: client,
            callbacks: QuickChatPanelController.Callbacks(
                onOpenInAgentBase: { [weak self] sessionKey in
                    self?.summonAgentsWorkspace(sessionKey: sessionKey)
                },
                onClipUpdated: { [weak self] count in
                    DispatchQueue.main.async {
                        self?.dockController.updateClipCount(count)
                        self?.panelController.notifyClipUpdated()
                    }
                }
            )
        )
        quickNoteController = QuickNotePanelController(
            client: client,
            callbacks: QuickNotePanelController.Callbacks(
                onOpenInLibrary: { [weak self] pageId in
                    self?.summonScratchpadWorkspace(pageId: pageId)
                },
                onOpenNote: { [weak self] target, docId in
                    self?.summonLibraryNote(target: target, docId: docId)
                }
            )
        )
        hotKeyManager = HotKeyManager(
            onStatusChange: { [weak self] active, desc in
                self?.logDiagnostic("hotkey status: active=\(active) (\(desc))")
                DispatchQueue.main.async {
                    guard let self else { return }
                    let wasTrusted = self.lastKnownAccessibilityTrusted
                    let nowTrusted = AXIsProcessTrusted()
                    self.lastKnownAccessibilityTrusted = nowTrusted
                    self.refreshMenuStates()
                    if !wasTrusted && nowTrusted {
                        self.hasPromptedAccessibilityThisSession = false
                        let hint = self.config.hotKeyHint(for: .clipSelection)
                        let label = hint.isEmpty ? "悬浮栏「划词」" : "\(hint) 与悬浮栏「划词」"
                        self.toast.show("✓ 辅助功能权限已生效，\(label)立即可用", duration: 3.0)
                    }
                }
            },
            onAction: { [weak self] action in
                self?.handleHotKey(action)
            }
        )
        pinnedImageManager = PinnedImageManager(
            callbacks: PinnedImageManager.Callbacks(
                onAskQuickChat: { [weak self] image, origin in
                    self?.openQuickChatWithImage(image, origin: origin)
                },
                onSendToClip: { [weak self] image, origin in
                    self?.sendImageToQuickClip(image, origin: origin)
                },
                onToast: { [weak self] msg, dur in
                    self?.toast.show(msg, duration: dur)
                }
            )
        )
        screenshotController = ScreenshotCaptureController(
            callbacks: ScreenshotCaptureController.Callbacks(
                onFinish: { [weak self] finishAction in
                    self?.handleScreenshotFinished(finishAction)
                },
                onCancel: {},
                onToast: { [weak self] msg, dur in
                    self?.toast.show(msg, duration: dur)
                }
            )
        )

        let initialPetPref = currentPetPreferenceFromConfig()
        let initialPets = discoverPetCatalog()
        dockController = FloatingDockController(
            initialSnapshot: recorder.snapshot(),
            petPreference: initialPetPref,
            petCatalog: initialPets,
            callbacks: FloatingDockController.Callbacks(
                onStartRecording: { [weak self] mode in self?.startRecordingFromDock(mode: mode) },
                onPauseToggle: { [weak self] in self?.togglePauseRecording() },
                onStopRecording: { [weak self] in self?.stopRecordingFromDock() },
                onSubmitMarker: { [weak self] text in self?.submitMarkerFromDock(text) },
                onClipSelection: { [weak self] in self?.captureSelectionAndSend() },
                onClipClipboard: { [weak self] in self?.captureClipboardNow() },
                onDropContent: { [weak self] content in self?.handleDroppedDockContent(content) },
                onOpenMeetingTab: { [weak self] in self?.summonMeetingTab() },
                onOpenQuickChat: { [weak self] in self?.openQuickChatFromDock() },
                onOpenQuickNote: { [weak self] in self?.openQuickNoteFromTrigger() },
                onOpenLauncher: { [weak self] in self?.openQuickLauncher(tab: .all, source: .dock) },
                onOpenClipboardHistory: { [weak self] in self?.openQuickLauncher(tab: .clipboard, source: .dock) },
                onCaptureScreenshot: { [weak self] in self?.startScreenshotCapture() },
                onPinClipboardImage: { [weak self] in self?.pinClipboardImageAction() },
                onOpenMail: { [weak self] threadId in self?.summonMailWorkspace(threadId: threadId) },
                onRequestMailPreview: { [weak self] in self?.showLatestUnreadPreviewFromDock() },
                onMarkMailRead: { [weak self] notice in self?.markMailReadFromDock(notice) },
                onOpenAgentSession: { [weak self] sessionKey in self?.summonAgentsWorkspace(sessionKey: sessionKey) },
                onPetPreferenceChanged: { [weak self] pref in self?.applyPetPreferenceFromDock(pref) },
                onOpenCustomPetsFolder: { [weak self] in self?.openCustomPetsFolder() },
                onHideDock: { [weak self] in self?.toggleFloatingDockAction() }
            )
        )

        recorder.onStateChanged = { [weak self] snap in
            DispatchQueue.main.async {
                self?.dockController.update(snapshot: snap)
                self?.refreshMenuStates()
            }
        }

        startRecorderBridge()
        setupApplicationMenuBar()
        setupStatusBar()
        reconfigureHotKeys()
        if config.showFloatingDock {
            dockController.show()
        }
        let silentLoginBoot = parsed.launchedFromLoginItem && config.launchAtLoginSilently
        let shouldOpenMainWindow = parsed.openWorkspaceOnLaunch
            || (!launchedAsFollower && config.isNativeWindowMode && !silentLoginBoot)
        if shouldOpenMainWindow {
            workspaceWindowController.show(fragment: parsed.initialWorkspaceFragment)
        }
        if parsed.openSettingsOnLaunch {
            workspaceWindowController.openUnifiedSettings(tab: "desktop")
        }
        syncActivationPolicy()
        refreshMenuStates()
        startLifecycleWatchdog()
        startDockRefreshTimer()
        startMailBadgeSyncTimer()

        let bundleFingerprint = (Bundle.main.object(forInfoDictionaryKey: "SilingSourceFingerprint") as? String) ?? ""
        logDiagnostic("launched pid=\(ProcessInfo.processInfo.processIdentifier) port=\(config.port) bridgePort=\(bridgeServer?.boundPort ?? 0) dock=\(config.showFloatingDock) openMode=\(config.openMode) openWorkspace=\(shouldOpenMainWindow) follower=\(launchedAsFollower) loginItem=\(parsed.launchedFromLoginItem) trusted=\(AXIsProcessTrusted()) carbonActive=\(hotKeyManager.isCarbonActive) fp=\(bundleFingerprint.prefix(12)) bundle=\(Bundle.main.bundlePath)")
        if !silentLoginBoot {
            toast.show(
                shouldOpenMainWindow
                    ? "✓ Siling 已启动（⌘, 打开 Siling 设置）"
                    : "✓ Siling 桌面伙伴已就绪",
                duration: 2.6
            )
        }

        Task { [weak self] in
            guard let self else { return }
            if silentLoginBoot && self.config.autoStartWorkspace {
                _ = try? await self.client.ensureWorkspaceRunning(forceAutoStart: true)
            }
            if await self.client.isServerReachable() {
                self.everObservedWorkspaceAlive = true
                let flushed = await self.client.flushOfflineQueue()
                if flushed > 0 {
                    self.toast.show("已同步 \(flushed) 条离线剪藏片段")
                }
                await self.refreshMailBadgeFromServer()
                await self.refreshAgentActivityFromServer()
            }
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if isStoppingBackendForQuit {
            return .terminateLater
        }
        if recorder.snapshot().state != .idle && !skipStopBackendOnQuit {
            NSApp.activate(ignoringOtherApps: true)
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "当前正在会议录音中"
            alert.informativeText = "退出 Siling 将立即结束当前会议录音。你可以先返回停止录音，或直接停止并退出。"
            alert.addButton(withTitle: "继续录音")
            alert.addButton(withTitle: "停止录音并退出")
            if alert.runModal() == .alertFirstButtonReturn {
                return .terminateCancel
            }
        }

        let myPid = ProcessInfo.processInfo.processIdentifier
        let replacedByAnotherInstance = ["com.siling.app"].contains { bid in
            NSRunningApplication.runningApplications(withBundleIdentifier: bid)
                .contains { $0.processIdentifier != myPid && !$0.isTerminated }
        }

        guard config != nil,
              config.stopBackendOnQuit,
              !launchedAsFollower,
              !skipStopBackendOnQuit,
              !replacedByAnotherInstance else {
            return .terminateNow
        }

        isStoppingBackendForQuit = true
        let cfg = config!
        toast.show("正在停止本地后台服务并退出 Siling…", duration: 2.0)
        DispatchQueue.global(qos: .userInitiated).async {
            LocalStackManager.stopBackendServices(config: cfg, stopApi: true)
            DispatchQueue.main.async {
                NSApp.reply(toApplicationShouldTerminate: true)
            }
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        logDiagnostic("applicationWillTerminate pid=\(ProcessInfo.processInfo.processIdentifier) followDsh=\(config?.followDshLifecycle ?? false)", sync: true)
        watchdogTimer?.invalidate()
        dockRefreshTimer?.invalidate()
        mailBadgeTimer?.invalidate()
        clipboardMonitor?.stop()
        appSearchIndex?.stopLiveMonitoring()
        fileSearchEngine?.cancel()
        hotKeyManager?.stop()
        if recorder.snapshot().state != .idle {
            _ = try? recorder.stop()
        }
        bridgeServer?.stop()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        workspaceWindowController?.show()
        return true
    }

    private func refreshDockIconFromBundle() {
        guard let iconURL = Bundle.main.url(forResource: "AppIcon", withExtension: "icns"),
              let iconImage = NSImage(contentsOf: iconURL) else {
            return
        }
        NSApp.applicationIconImage = iconImage
        NSApp.dockTile.display()
    }

    private func syncActivationPolicy() {
        let shouldBeRegular = (workspaceWindowController?.isVisible == true) || (config?.isNativeWindowMode == true)
        let target: NSApplication.ActivationPolicy = shouldBeRegular ? .regular : .accessory
        let policyChanged = NSApp.activationPolicy() != target
        if policyChanged {
            NSApp.setActivationPolicy(target)
        }
        if shouldBeRegular {
            refreshDockIconFromBundle()
        }
        if policyChanged && shouldBeRegular && workspaceWindowController?.isVisible == true {
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    private var shouldRouteToNativeWindow: Bool {
        config.isNativeWindowMode || workspaceWindowController.isVisible
    }

    private func terminateDuplicateInstances() {
        let myPid = ProcessInfo.processInfo.processIdentifier
        var targetBundleIds = Set(["com.siling.app"])
        if let bundleId = Bundle.main.bundleIdentifier {
            targetBundleIds.insert(bundleId)
        }
        var retiring: [NSRunningApplication] = []
        for bid in targetBundleIds {
            for app in NSRunningApplication.runningApplications(withBundleIdentifier: bid) {
                if app.processIdentifier != myPid {
                    app.terminate()
                    retiring.append(app)
                }
            }
        }
        if !retiring.isEmpty {
            let deadline = Date().addingTimeInterval(1.2)
            while Date() < deadline && retiring.contains(where: { !$0.isTerminated }) {
                Thread.sleep(forTimeInterval: 0.05)
            }
        }
    }

    // MARK: - Loopback Recorder Bridge (Web <-> Native Sync)

    private func startRecorderBridge() {
        bridgeServer?.stop()
        let server = RecorderBridgeServer(
            bridgeFileURL: config.recorderBridgeFileURL,
            handlers: RecorderBridgeServer.Handlers(
                onStatus: { [weak self] in
                    guard let self else { return ["state": "idle"] }
                    return Self.snapshotDict(self.recorder.snapshot())
                },
                onStart: { [weak self] meetingId, modeStr, outputDir in
                    guard let self else { throw MeetingRecorderError.notRecording }
                    let mode = RecordingMode(rawValue: modeStr) ?? .dual
                    self.warnedSystemSilent = false
                    self.activeNativeMeetingId = meetingId
                    let snap = try self.recorder.start(
                        meetingId: meetingId,
                        mode: mode,
                        outputDir: URL(fileURLWithPath: outputDir, isDirectory: true)
                    )
                    DispatchQueue.main.async {
                        self.dockController.update(snapshot: snap)
                        if self.config.showFloatingDock { self.dockController.show() }
                    }
                    return Self.snapshotDict(snap)
                },
                onPause: { [weak self] in
                    guard let self else { throw MeetingRecorderError.notRecording }
                    return Self.snapshotDict(try self.recorder.pause())
                },
                onResume: { [weak self] in
                    guard let self else { throw MeetingRecorderError.notRecording }
                    return Self.snapshotDict(try self.recorder.resume())
                },
                onStop: { [weak self] in
                    guard let self else { throw MeetingRecorderError.notRecording }
                    let result = try self.recorder.stop()
                    self.activeNativeMeetingId = ""
                    return [
                        "meetingId": result.meetingId,
                        "mode": result.mode.rawValue,
                        "durationMs": result.durationMs,
                        "micPath": result.micPath,
                        "systemPath": result.systemPath,
                    ]
                },
                onAssistantStatus: { [weak self] in
                    guard let self else { return ["running": false] }
                    var snap = self.assistantStatusDictOnMain()
                    let cfg = self.runOnMain { self.config! }
                    let backend = LocalStackManager.probeStatus(config: cfg)
                    snap["apiRunning"] = backend.apiRunning
                    snap["apiPort"] = backend.apiPort
                    snap["dshRunning"] = backend.dshRunning
                    snap["dshPort"] = backend.dshPort
                    return snap
                },
                onAssistantConfig: { [weak self] patch in
                    guard let self else {
                        throw NSError(domain: "Siling", code: 1, userInfo: [NSLocalizedDescriptionKey: "悬浮助手未就绪"])
                    }
                    return self.applyAssistantConfigOnMain(patch)
                },
                onAssistantAction: { [weak self] action, payload in
                    guard let self else {
                        throw NSError(domain: "Siling", code: 1, userInfo: [NSLocalizedDescriptionKey: "悬浮助手未就绪"])
                    }
                    return try self.performAssistantActionOnMain(action, payload: payload)
                },
                onMailNotify: { [weak self] payload in
                    guard let self else { return ["ok": false] }
                    return self.handleMailNotifyOnMain(payload)
                },
                onAgentStatus: { [weak self] payload in
                    guard let self else { return ["ok": false] }
                    return self.handleAgentStatusOnMain(payload)
                }
            )
        )
        do {
            try server.start()
            self.bridgeServer = server
        } catch {
            logDiagnostic("recorder bridge failed: \(error.localizedDescription)")
        }
    }

    private static func snapshotDict(_ s: RecordingSnapshot) -> [String: Any] {
        [
            "state": s.state.rawValue,
            "meetingId": s.meetingId,
            "mode": s.mode.rawValue,
            "elapsedMs": s.elapsedMs,
            "micLevel": s.micLevel,
            "systemLevel": s.systemLevel,
            "systemSilentWarning": s.systemSilentWarning,
            "micPath": s.micPath,
            "systemPath": s.systemPath,
        ]
    }

    private func runOnMain<T>(_ work: () throws -> T) rethrows -> T {
        if Thread.isMainThread {
            return try work()
        }
        return try DispatchQueue.main.sync(execute: work)
    }

    private func assistantStatusDictOnMain() -> [String: Any] {
        runOnMain {
            let rec = recorder.snapshot()
            var status: [String: Any] = [
                "running": true,
                "supportsLiveControl": true,
                "pid": Int(ProcessInfo.processInfo.processIdentifier),
                "bundlePath": Bundle.main.bundlePath,
                "sourceFingerprint": (Bundle.main.object(forInfoDictionaryKey: "SilingSourceFingerprint") as? String) ?? "",
                "port": config.port,
                "workspaceCheckout": config.workspaceCheckout,
                "libraryRoot": config.libraryRoot,
                "dockVisible": dockController.isVisible,
                "showFloatingDock": config.showFloatingDock,
                "hotkeysEnabled": config.hotkeysEnabled,
                "openMode": config.openMode,
                "alwaysOnTop": config.alwaysOnTop,
                "followDshLifecycle": config.followDshLifecycle,
                "autoStartWorkspace": config.autoStartWorkspace,
                "autoLaunchOnWorkspaceStart": config.autoLaunchOnWorkspaceStart,
                "launchAtLogin": loginItemManager.isEnabled(),
                "loginItemTarget": loginItemManager.configuredAppPath() ?? "",
                "launcherLogPath": LocalStackManager.launcherLogURL.path,
                "launchAtLoginSilently": config.launchAtLoginSilently,
                "stopBackendOnQuit": config.stopBackendOnQuit,
                "hibernateOnWindowClose": config.hibernateOnWindowClose,
                "mailNotificationsEnabled": config.mailNotificationsEnabled,
                "mailUnreadCount": mailUnreadCount,
                "petEnabled": config.petEnabled,
                "petId": config.petId,
                "petSize": config.petSize,
                "petFollowCursor": config.petFollowCursor,
                "petRoamEnabled": config.petRoamEnabled,
                "petEdgeSnapEnabled": config.petEdgeSnapEnabled,
                "petIdleActionsEnabled": config.petIdleActionsEnabled,
                "petRestReminderEnabled": config.petRestReminderEnabled,
                "petRestReminderIntervalMinutes": config.petRestReminderIntervalMinutes,
                "petRestReminderStyle": config.petRestReminderStyle,
                "petRestReminderMode": config.petRestReminderMode,
                "petRestBreakDurationMinutes": config.petRestBreakDurationMinutes,
                "petRestAggressiveAction": config.petRestAggressiveAction,
                "petRestBreakActive": dockController.isCenterStageBreakActive,
                "launcherEnabled": config.launcherEnabled,
                "launcherAnchorMode": config.launcherAnchorMode,
                "launcherVisible": quickLauncherController?.isVisible ?? false,
                "clipboardHistoryEnabled": config.clipboardHistoryEnabled,
                "clipboardHistoryMaxItems": config.clipboardHistoryMaxItems,
                "clipboardHistoryRetentionDays": config.clipboardHistoryRetentionDays,
                "clipboardAutoPaste": config.clipboardAutoPaste,
                "clipboardHistoryCount": clipboardStore?.count ?? 0,
                "screenshotHotkeysEnabled": config.screenshotHotkeysEnabled,
                "screenshotAutoDetectElements": config.screenshotAutoDetectElements,
                "pinnedImagesCount": pinnedImageManager?.activeCount ?? 0,
                "screenRecordingTrusted": CGPreflightScreenCaptureAccess(),
                "indexedAppCount": appSearchIndex?.allApps.count ?? 0,
                "petDockedEdge": dockController.currentDockedEdge.rawValue,
                "availablePets": dockController.availablePets.map { $0.toSummaryDict() },
                "activePet": dockController.activePet?.toSummaryDict() ?? [:],
                "agentState": dockController.currentAgentActivity.state,
                "agentLabel": dockController.currentAgentActivity.label,
                "panelVisible": panelController.isVisible,
                "workspaceWindowVisible": workspaceWindowController.isVisible,
                "accessibilityTrusted": AXIsProcessTrusted(),
                "hotkeyBindings": config.hotkeyBindings.mapValues { $0.toDictionary() },
                "hotkeyStatuses": hotKeyManager.statusesDictionary(),
                "hotkeyStatus": hotKeyManager.statusDescription,
                "recordingState": rec.state.rawValue,
                "recordingMode": rec.mode.rawValue,
            ]
            if let remSec = dockController.restReminderRemainingSeconds {
                status["petRestReminderRemainingSeconds"] = remSec
            }
            if let breakRemSec = dockController.centerStageBreakRemainingSeconds {
                status["petRestBreakRemainingSeconds"] = breakRemSec
            }
            return status
        }
    }

    private func discoverPetCatalog() -> [PetPackage] {
        PetCatalog.discoverPets(
            searchRoots: PetCatalog.defaultSearchRoots(
                bundleResourceURL: Bundle.main.resourceURL,
                workspaceCheckout: config.workspaceCheckout
            )
        )
    }

    private func currentPetPreferenceFromConfig() -> FloatingDockController.PetPreference {
        FloatingDockController.PetPreference(
            enabled: config.petEnabled,
            petId: config.petId,
            size: PetSizePreset.parse(config.petSize),
            followCursor: config.petFollowCursor,
            roamEnabled: config.petRoamEnabled,
            edgeSnapEnabled: config.petEdgeSnapEnabled,
            idleActionsEnabled: config.petIdleActionsEnabled,
            restReminderEnabled: config.petRestReminderEnabled,
            restReminderIntervalMinutes: config.petRestReminderIntervalMinutes,
            restReminderStyle: PetRestReminderStyle.parse(config.petRestReminderStyle),
            restReminderMode: PetRestReminderMode.parse(config.petRestReminderMode),
            restBreakDurationMinutes: config.petRestBreakDurationMinutes,
            restAggressiveAction: config.petRestAggressiveAction
        )
    }

    private func applyPetPreferenceFromDock(_ pref: FloatingDockController.PetPreference) {
        config.petEnabled = pref.enabled
        config.petId = pref.petId
        config.petSize = pref.size.rawValue
        config.petFollowCursor = pref.followCursor
        config.petRoamEnabled = pref.roamEnabled
        config.petEdgeSnapEnabled = pref.edgeSnapEnabled
        config.petIdleActionsEnabled = pref.idleActionsEnabled
        config.petRestReminderEnabled = pref.restReminderEnabled
        config.petRestReminderIntervalMinutes = ClipperConfig.clampRestReminderIntervalMinutes(pref.restReminderIntervalMinutes)
        config.petRestReminderStyle = pref.restReminderStyle.rawValue
        config.petRestReminderMode = pref.restReminderMode.rawValue
        config.petRestBreakDurationMinutes = ClipperConfig.clampRestBreakDurationMinutes(pref.restBreakDurationMinutes)
        config.petRestAggressiveAction = ClipperConfig.normalizeRestAggressiveAction(pref.restAggressiveAction)
        persistConfig()
        settingsWindowController?.syncFromConfig()
        refreshMenuStates()
    }

    private func availableRestActionOptions() -> [(id: String, label: String)] {
        var opts: [(id: String, label: String)] = []
        if let acts = dockController?.activePet?.interactiveExtraActions {
            for act in acts {
                opts.append((id: act.id, label: act.label))
            }
        }
        opts.append((id: PetAnimationState.waving.rawValue, label: "挥手打招呼"))
        opts.append((id: PetAnimationState.jumping.rawValue, label: "开心跳"))
        return opts
    }

    private func openCustomPetsFolder() {
        let dir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".siling-pets", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        NSWorkspace.shared.open(dir)
    }

    private func handleAgentStatusOnMain(_ payload: [String: Any]) -> [String: Any] {
        runOnMain {
            let activity = PetAgentActivity.fromDictionary(payload)
            dockController.updateAgentActivity(activity)
            return [
                "ok": true,
                "state": activity.state,
                "petEnabled": config.petEnabled,
            ]
        }
    }

    private func refreshAgentActivityFromServer() async {
        guard let activity = try? await client.fetchAgentActivitySummary() else { return }
        await MainActor.run {
            self.dockController.updateAgentActivity(activity)
        }
    }

    private func applyAssistantConfigOnMain(_ patch: [String: Any]) -> [String: Any] {
        runOnMain {
            if let showDock = patch["showFloatingDock"] as? Bool {
                config.showFloatingDock = showDock
                if showDock {
                    dockController.show()
                } else {
                    dockController.hide()
                }
            }
            var hotkeysChanged = false
            if let hk = patch["hotkeysEnabled"] as? Bool, hk != config.hotkeysEnabled {
                config.hotkeysEnabled = hk
                hotkeysChanged = true
            }
            if let launcherOn = patch["launcherEnabled"] as? Bool, launcherOn != config.launcherEnabled {
                config.launcherEnabled = launcherOn
                hotkeysChanged = true
            }
            if let shotOn = patch["screenshotHotkeysEnabled"] as? Bool, shotOn != config.screenshotHotkeysEnabled {
                config.screenshotHotkeysEnabled = shotOn
                hotkeysChanged = true
            }
            if let autoDetect = patch["screenshotAutoDetectElements"] as? Bool {
                config.screenshotAutoDetectElements = autoDetect
            }
            if let rawBindings = patch["hotkeyBindings"] as? [String: Any] {
                config.hotkeyBindings = HotKeyBinding.sanitizeMap(rawBindings)
                hotkeysChanged = true
            }
            if hotkeysChanged {
                reconfigureHotKeys()
            }
            if let anchor = patch["launcherAnchorMode"] as? String, ["auto", "center", "dock"].contains(anchor) {
                config.launcherAnchorMode = anchor
            }
            if let clipHistOn = patch["clipboardHistoryEnabled"] as? Bool, clipHistOn != config.clipboardHistoryEnabled {
                config.clipboardHistoryEnabled = clipHistOn
                if clipHistOn {
                    clipboardMonitor.start()
                } else {
                    clipboardMonitor.stop()
                }
            }
            var clipLimitsChanged = false
            if let maxItems = patch["clipboardHistoryMaxItems"] as? Int {
                config.clipboardHistoryMaxItems = min(1000, max(20, maxItems))
                clipLimitsChanged = true
            }
            if let retention = patch["clipboardHistoryRetentionDays"] as? Int {
                config.clipboardHistoryRetentionDays = min(365, max(1, retention))
                clipLimitsChanged = true
            }
            if clipLimitsChanged {
                clipboardStore.updateLimits(
                    maxItems: config.clipboardHistoryMaxItems,
                    retentionDays: config.clipboardHistoryRetentionDays
                )
            }
            if let autoPaste = patch["clipboardAutoPaste"] as? Bool {
                config.clipboardAutoPaste = autoPaste
            }
            if let mode = patch["openMode"] as? String, ["native", "web", "panel"].contains(mode) {
                config.openMode = mode
                syncActivationPolicy()
            }
            if let requestedPort = (patch["port"] as? Int)
                ?? (patch["port"] as? Double).map({ Int($0.rounded()) }),
               (requestedPort == 3081 || requestedPort == 3082),
               requestedPort != config.port {
                if requestedPort == 3082 {
                    selectPort3082()
                } else {
                    selectPort3081()
                }
            }
            if let onTop = patch["alwaysOnTop"] as? Bool {
                config.alwaysOnTop = onTop
                panelController.applyAlwaysOnTop(onTop)
            }
            if let follow = patch["followDshLifecycle"] as? Bool {
                config.followDshLifecycle = follow
                if patch["autoStartWorkspace"] == nil {
                    config.autoStartWorkspace = !follow
                }
                missedHealthChecks = 0
            }
            if let autoStart = patch["autoStartWorkspace"] as? Bool {
                config.autoStartWorkspace = autoStart
            }
            if let autoLaunch = patch["autoLaunchOnWorkspaceStart"] as? Bool {
                config.autoLaunchOnWorkspaceStart = autoLaunch
            }
            var loginItemChanged = false
            if let loginOn = patch["launchAtLogin"] as? Bool {
                config.launchAtLogin = loginOn
                loginItemChanged = true
            }
            if let loginSilent = patch["launchAtLoginSilently"] as? Bool {
                config.launchAtLoginSilently = loginSilent
                if config.launchAtLogin {
                    loginItemChanged = true
                }
            }
            if loginItemChanged {
                let targetApp = LoginItemManager.preferredInstalledAppPath()
                do {
                    try loginItemManager.setEnabled(
                        config.launchAtLogin,
                        appPath: targetApp,
                        silent: config.launchAtLoginSilently
                    )
                    toast.show(
                        config.launchAtLogin
                            ? (config.launchAtLoginSilently ? "✓ 已开启开机静默自启" : "✓ 已开启开机自动启动 Siling")
                            : "已关闭开机自动启动",
                        duration: 2.2
                    )
                } catch {
                    config.launchAtLogin = loginItemManager.isEnabled()
                    toast.show("设置开机自启失败：\(error.localizedDescription)", duration: 3.2)
                }
            }
            if let stopOnQuit = patch["stopBackendOnQuit"] as? Bool {
                config.stopBackendOnQuit = stopOnQuit
            }
            if let hibernateOnClose = patch["hibernateOnWindowClose"] as? Bool {
                config.hibernateOnWindowClose = hibernateOnClose
            }
            if let mailNotify = patch["mailNotificationsEnabled"] as? Bool {
                config.mailNotificationsEnabled = mailNotify
                if !mailNotify {
                    dockController.dismissMailAlert()
                }
            }
            var petChanged = false
            if let petOn = patch["petEnabled"] as? Bool {
                config.petEnabled = petOn
                petChanged = true
            }
            if let petId = patch["petId"] as? String {
                let clean = petId.trimmingCharacters(in: .whitespacesAndNewlines)
                if !clean.isEmpty {
                    config.petId = clean
                    petChanged = true
                }
            }
            if let petSize = patch["petSize"] as? String, ["small", "medium", "large"].contains(petSize) {
                config.petSize = petSize
                petChanged = true
            }
            if let followCursor = patch["petFollowCursor"] as? Bool {
                config.petFollowCursor = followCursor
                petChanged = true
            }
            if let roam = patch["petRoamEnabled"] as? Bool {
                config.petRoamEnabled = roam
                petChanged = true
            }
            if let edgeSnap = patch["petEdgeSnapEnabled"] as? Bool {
                config.petEdgeSnapEnabled = edgeSnap
                petChanged = true
            }
            if let idleActions = patch["petIdleActionsEnabled"] as? Bool {
                config.petIdleActionsEnabled = idleActions
                petChanged = true
            }
            if let restEnabled = patch["petRestReminderEnabled"] as? Bool {
                config.petRestReminderEnabled = restEnabled
                petChanged = true
            }
            if let restMins = (patch["petRestReminderIntervalMinutes"] as? Int)
                ?? (patch["petRestReminderIntervalMinutes"] as? Double).map({ Int($0.rounded()) }) {
                config.petRestReminderIntervalMinutes = ClipperConfig.clampRestReminderIntervalMinutes(restMins)
                petChanged = true
            }
            if let restStyle = patch["petRestReminderStyle"] as? String {
                config.petRestReminderStyle = ClipperConfig.normalizeRestReminderStyle(restStyle)
                petChanged = true
            }
            if let restMode = patch["petRestReminderMode"] as? String {
                config.petRestReminderMode = ClipperConfig.normalizeRestReminderMode(restMode)
                petChanged = true
            }
            if let breakMins = (patch["petRestBreakDurationMinutes"] as? Int)
                ?? (patch["petRestBreakDurationMinutes"] as? Double).map({ Int($0.rounded()) }) {
                config.petRestBreakDurationMinutes = ClipperConfig.clampRestBreakDurationMinutes(breakMins)
                petChanged = true
            }
            if let aggAction = patch["petRestAggressiveAction"] as? String {
                config.petRestAggressiveAction = ClipperConfig.normalizeRestAggressiveAction(aggAction)
                petChanged = true
            }
            if petChanged {
                let catalog = discoverPetCatalog()
                dockController.updatePetPreference(currentPetPreferenceFromConfig(), catalog: catalog)
            }
            persistConfig()
            settingsWindowController?.syncFromConfig()
            refreshMenuStates()
            return assistantStatusDictOnMain()
        }
    }

    private func performAssistantActionOnMain(_ action: String, payload: [String: Any]) throws -> [String: Any] {
        try runOnMain {
            switch action {
            case "openWorkspace":
                let fragment = (payload["hash"] as? String) ?? (payload["fragment"] as? String)
                workspaceWindowController.show(fragment: fragment)
                return assistantStatusDictOnMain()
            case "closeWorkspace":
                workspaceWindowController.hide()
                return assistantStatusDictOnMain()
            case "hibernateWorkspace":
                workspaceWindowController.hibernateAndHide()
                return assistantStatusDictOnMain()
            case "openPanel":
                panelController.show(returningFocusTo: nil)
                return assistantStatusDictOnMain()
            case "closePanel":
                panelController.hide(restoreFocus: false)
                return assistantStatusDictOnMain()
            case "openLauncher":
                openQuickLauncher(tab: .all, source: .menu)
                return assistantStatusDictOnMain()
            case "openClipboardHistory":
                openQuickLauncher(tab: .clipboard, source: .menu)
                return assistantStatusDictOnMain()
            case "clearClipboardHistory":
                _ = clearClipboardHistoryAction()
                return assistantStatusDictOnMain()
            case "startScreenshot":
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                    self?.startScreenshotCapture()
                }
                return assistantStatusDictOnMain()
            case "pinClipboard":
                pinClipboardImageAction()
                return assistantStatusDictOnMain()
            case "closeAllPins":
                pinnedImageManager.closeAll()
                return assistantStatusDictOnMain()
            case "openQuickChat":
                let attach = payload["attach"] as? Bool ?? false
                let text = payload["text"] as? String ?? ""
                let html = payload["html"] as? String ?? ""
                let sourceApp = payload["sourceApp"] as? String ?? ""
                let bundleId = payload["bundleId"] as? String ?? ""
                let windowTitle = payload["windowTitle"] as? String ?? (payload["title"] as? String ?? "")
                let pageUrl = payload["pageUrl"] as? String ?? (payload["url"] as? String ?? "")
                let contextKind = payload["contextKind"] as? String ?? ""
                let imageDataBase64 = payload["imageDataBase64"] as? String ?? ""
                let imageName = payload["imageName"] as? String ?? ""
                let imageMimeType = payload["imageMimeType"] as? String ?? "image/png"
                let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
                quickChatController.show(
                    nearDockFrame: dockFrame,
                    returningFocusTo: nil,
                    selectionHTML: html,
                    selectionText: text,
                    sourceApp: sourceApp,
                    sourceBundleId: bundleId,
                    windowTitle: windowTitle,
                    attachSelection: attach,
                    pageUrl: pageUrl,
                    imageDataBase64: imageDataBase64,
                    imageName: imageName,
                    imageMimeType: imageMimeType,
                    contextKind: contextKind
                )
                return assistantStatusDictOnMain()
            case "openQuickNote":
                let createNew = payload["createNew"] as? Bool ?? false
                let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
                quickNoteController.show(nearDockFrame: dockFrame, returningFocusTo: nil, createNew: createNew)
                return assistantStatusDictOnMain()
            case "openScreenRecordingSettings":
                if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
                    NSWorkspace.shared.open(url)
                }
                return assistantStatusDictOnMain()
            case "openAccessibilitySettings":
                if !AXIsProcessTrusted() {
                    promptAccessibilityIfNeeded()
                }
                if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
                    NSWorkspace.shared.open(url)
                }
                return assistantStatusDictOnMain()
            case "openAudioSettings":
                if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
                    NSWorkspace.shared.open(url)
                }
                return assistantStatusDictOnMain()
            case "testMailNotice":
                let sample = FloatingDockController.MailNotice(
                    unreadCount: max(1, mailUnreadCount),
                    newCount: 1,
                    accountName: "邮件工作台",
                    sender: "Library 邮件助手",
                    subject: "悬浮栏新邮件提醒已连通，支持预览简介与一键已读",
                    snippet: "这是一条示例邮件简介：看一眼内容就能决定点右侧「已读」直接略过，或点「查看」打开正文。",
                    threadId: "",
                    messageId: "",
                    isManualPreview: false,
                    isDemo: true
                )
                if dockController.isVisible {
                    dockController.showNewMailAlert(sample, duration: 10.0)
                } else {
                    toast.show("✉ 新邮件（\(sample.accountName)）：\(sample.sender) — \(sample.subject)", duration: 4.0)
                }
                return assistantStatusDictOnMain()
            case "petReaction":
                let raw = (payload["reaction"] as? String ?? "waving").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if !dockController.isVisible {
                    dockController.show()
                }
                if raw == "dock-left" {
                    dockController.setDockedEdge(.left)
                    return assistantStatusDictOnMain()
                }
                if raw == "dock-right" {
                    dockController.setDockedEdge(.right)
                    return assistantStatusDictOnMain()
                }
                if raw == "undock" {
                    dockController.setDockedEdge(.none)
                    return assistantStatusDictOnMain()
                }
                if raw == "stop" {
                    dockController.stopActivePetAction()
                    return assistantStatusDictOnMain()
                }
                if raw == PetRestReminderScheduler.defaultActionId {
                    dockController.triggerRestReminder(isScheduled: false, styleOverride: .gentle)
                    return assistantStatusDictOnMain()
                }
                if raw == PetRestReminderScheduler.tsundereActionId {
                    dockController.triggerRestReminder(isScheduled: false, styleOverride: .tsundere)
                    return assistantStatusDictOnMain()
                }
                if raw == "rest-reminder-preview" {
                    dockController.triggerRestReminder(isScheduled: false)
                    return assistantStatusDictOnMain()
                }
                if raw == "rest-reminder-aggressive-preview" {
                    dockController.triggerRestReminder(isScheduled: false, modeOverride: .aggressive)
                    return assistantStatusDictOnMain()
                }
                if raw == "rest-reminder-dismiss" {
                    dockController.dismissCenterStageBreak(snoozeMinutes: nil)
                    return assistantStatusDictOnMain()
                }
                if raw == "rest-reminder-drawer" {
                    dockController.openRestTimerDrawer()
                    return assistantStatusDictOnMain()
                }
                if raw == "rest-reminder-reset" {
                    dockController.resetRestReminderTimer()
                    return assistantStatusDictOnMain()
                }
                if raw == "rest-reminder-snooze" {
                    let snoozeMins = (payload["minutes"] as? Int) ?? 5
                    dockController.snoozeRestReminder(minutes: snoozeMins)
                    return assistantStatusDictOnMain()
                }
                let customCycles = payload["cycles"] as? Int
                if dockController.triggerExtraAction(id: raw, cycles: customCycles) {
                    return assistantStatusDictOnMain()
                }
                let state = PetAnimationState(rawValue: raw) ?? .waving
                let cycles = customCycles ?? ((state == .running || state == .waiting || state == .review) ? 3 : 2)
                let statusText: String
                let statusTone: PetStatusTone
                switch state {
                case .running: statusText = "预览：工作中…"; statusTone = .running
                case .waiting: statusText = "预览：等待确认"; statusTone = .waiting
                case .review: statusText = "预览：待查看"; statusTone = .review
                case .failed: statusText = "预览：出错提示"; statusTone = .failed
                default: statusText = ""; statusTone = .neutral
                }
                dockController.triggerPetReaction(state, cycles: cycles, statusText: statusText, statusTone: statusTone, allowWhileDocked: true)
                return assistantStatusDictOnMain()
            case "refreshPets":
                let catalog = discoverPetCatalog()
                dockController.updatePetPreference(currentPetPreferenceFromConfig(), catalog: catalog)
                return assistantStatusDictOnMain()
            case "openPetsFolder":
                openCustomPetsFolder()
                return assistantStatusDictOnMain()
            case "openNativeSettings":
                let tab = (payload["tab"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                workspaceWindowController.openUnifiedSettings(tab: (tab?.isEmpty == false) ? tab! : "desktop")
                return assistantStatusDictOnMain()
            case "openLog":
                openLauncherLogAction()
                return assistantStatusDictOnMain()
            case "resetAccessibility":
                performResetAndReauthorizeAccessibility()
                return assistantStatusDictOnMain()
            case "revealApp":
                revealAppInFinderAction()
                return assistantStatusDictOnMain()
            case "restartServices":
                if recorder.snapshot().state != .idle {
                    throw NSError(
                        domain: "Siling",
                        code: 2,
                        userInfo: [NSLocalizedDescriptionKey: "当前正在会议录音中，请先停止录音后再重启后台服务"]
                    )
                }
                restartBackendServices(completion: nil)
                return assistantStatusDictOnMain()
            case "stopServices":
                if recorder.snapshot().state != .idle {
                    throw NSError(
                        domain: "Siling",
                        code: 2,
                        userInfo: [NSLocalizedDescriptionKey: "当前正在会议录音中，请先停止录音后再停止后台服务"]
                    )
                }
                stopBackendServicesManually(completion: nil)
                return assistantStatusDictOnMain()
            case "quit":
                let force = payload["force"] as? Bool ?? false
                if recorder.snapshot().state != .idle && !force {
                    throw NSError(
                        domain: "Siling",
                        code: 2,
                        userInfo: [NSLocalizedDescriptionKey: "当前正在会议录音中，请先停止录音后再退出应用"]
                    )
                }
                let stopBackend = payload["stopBackend"] as? Bool ?? false
                skipStopBackendOnQuit = !stopBackend
                var snap = assistantStatusDictOnMain()
                snap["quitting"] = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                    NSApp.terminate(nil)
                }
                return snap
            default:
                throw NSError(
                    domain: "Siling",
                    code: 3,
                    userInfo: [NSLocalizedDescriptionKey: "未知操作: \(action)"]
                )
            }
        }
    }

    private func makeMailNotice(
        from msg: MailBadgeMessage,
        unreadCount: Int,
        newCount: Int = 1,
        isManualPreview: Bool = false
    ) -> FloatingDockController.MailNotice {
        FloatingDockController.MailNotice(
            unreadCount: max(unreadCount, 1),
            newCount: max(newCount, 1),
            accountName: msg.accountName,
            sender: msg.displaySender,
            subject: msg.subject,
            snippet: msg.snippet,
            threadId: msg.threadId,
            messageId: msg.messageId,
            isManualPreview: isManualPreview,
            isDemo: false
        )
    }

    private func handleMailNotifyOnMain(_ payload: [String: Any]) -> [String: Any] {
        runOnMain {
            let kind = (payload["kind"] as? String ?? "badge").lowercased()
            let unreadCount = max(0, (payload["unreadCount"] as? Int) ?? (payload["inboxUnread"] as? Int) ?? mailUnreadCount)
            let newCount = max(1, (payload["newCount"] as? Int) ?? 1)
            let latest = payload["latest"] as? [String: Any]
            let accountId = (latest?["accountId"] as? String) ?? (payload["accountId"] as? String) ?? ""
            let accountName = (payload["accountName"] as? String)
                ?? (latest?["accountName"] as? String)
                ?? ""
            let accountEmail = (latest?["accountEmail"] as? String) ?? (payload["accountEmail"] as? String) ?? ""
            let accountColor = (latest?["accountColor"] as? String) ?? (payload["accountColor"] as? String) ?? "#2563eb"
            let fromName = (latest?["fromName"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let fromAddr = (latest?["fromAddress"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let sender = !fromName.isEmpty ? fromName : fromAddr
            let subject = (latest?["subject"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let snippet = (latest?["snippet"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let threadId = (latest?["threadId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let messageId = (latest?["messageId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let sentAt = (latest?["sentAt"] as? Int64) ?? Int64((latest?["sentAt"] as? Int) ?? 0)

            mailUnreadCount = unreadCount
            let parsedLatest: MailBadgeMessage?
            if unreadCount == 0 {
                parsedLatest = nil
                latestUnreadMail = nil
            } else if !threadId.isEmpty || !messageId.isEmpty || !subject.isEmpty || !sender.isEmpty {
                let msg = MailBadgeMessage(
                    messageId: messageId,
                    threadId: threadId,
                    accountId: accountId,
                    accountName: accountName,
                    accountEmail: accountEmail,
                    accountColor: accountColor,
                    subject: subject,
                    fromName: fromName,
                    fromAddress: fromAddr,
                    snippet: snippet,
                    sentAt: sentAt
                )
                parsedLatest = msg
                latestUnreadMail = msg
            } else {
                parsedLatest = latestUnreadMail
            }

            if kind == "new_mail" && config.mailNotificationsEnabled {
                let notice = FloatingDockController.MailNotice(
                    unreadCount: unreadCount,
                    newCount: newCount,
                    accountName: accountName,
                    sender: sender,
                    subject: subject,
                    snippet: snippet,
                    threadId: threadId,
                    messageId: messageId,
                    isManualPreview: false,
                    isDemo: false
                )
                if dockController.isVisible {
                    dockController.showNewMailAlert(notice)
                } else {
                    let prefix = accountName.isEmpty ? "✉ 新邮件" : "✉ 新邮件（\(accountName)）"
                    let body = [sender, subject].filter { !$0.isEmpty }.joined(separator: " — ")
                    let more = newCount > 1 ? " 等\(newCount)封" : ""
                    toast.show("\(prefix)：\(body.isEmpty ? "收到新邮件" : body)\(more)", duration: 4.5)
                }
            } else {
                dockController.updateMailBadge(
                    unreadCount: unreadCount,
                    latestMail: parsedLatest
                )
            }

            refreshMenuStates()
            return ["ok": true, "unreadCount": mailUnreadCount, "notified": kind == "new_mail" && config.mailNotificationsEnabled]
        }
    }

    private func startMailBadgeSyncTimer() {
        mailBadgeTimer?.invalidate()
        mailBadgeTimer = Timer.scheduledTimer(withTimeInterval: 60.0, repeats: true) { [weak self] _ in
            guard let self else { return }
            Task { [weak self] in
                await self?.refreshMailBadgeFromServer()
            }
        }
    }

    private func refreshMailBadgeFromServer() async {
        guard let summary = try? await client.fetchMailBadge() else { return }
        await MainActor.run {
            self.mailUnreadCount = max(0, summary.inboxUnread)
            self.latestUnreadMail = summary.latestUnread
            self.dockController.updateMailBadge(
                unreadCount: self.mailUnreadCount,
                latestMail: summary.latestUnread
            )
            self.refreshMenuStates()
        }
    }

    private func showLatestUnreadPreviewFromDock() {
        if let cached = latestUnreadMail, (!cached.threadId.isEmpty || !cached.messageId.isEmpty) {
            let notice = makeMailNotice(
                from: cached,
                unreadCount: mailUnreadCount,
                newCount: 1,
                isManualPreview: true
            )
            dockController.showNewMailAlert(notice, duration: 20.0)
            return
        }
        Task { [weak self] in
            guard let self else { return }
            guard let summary = try? await self.client.fetchMailBadge() else {
                await MainActor.run {
                    self.summonMailWorkspace(threadId: self.latestUnreadMail?.threadId ?? "")
                }
                return
            }
            await MainActor.run {
                self.mailUnreadCount = max(0, summary.inboxUnread)
                self.latestUnreadMail = summary.latestUnread
                self.dockController.updateMailBadge(
                    unreadCount: self.mailUnreadCount,
                    latestMail: summary.latestUnread
                )
                self.refreshMenuStates()
                if self.mailUnreadCount > 0, let latest = summary.latestUnread {
                    let notice = self.makeMailNotice(
                        from: latest,
                        unreadCount: self.mailUnreadCount,
                        newCount: 1,
                        isManualPreview: true
                    )
                    self.dockController.showNewMailAlert(notice, duration: 20.0)
                } else {
                    self.toast.show("暂无未读邮件", duration: 1.8)
                }
            }
        }
    }

    private func markMailReadFromDock(_ notice: FloatingDockController.MailNotice) {
        if notice.isDemo || (notice.threadId.isEmpty && notice.messageId.isEmpty) {
            dockController.dismissMailAlert()
            toast.show("已关闭示例提醒", duration: 2.0)
            return
        }
        guard !isMarkingMailRead else { return }
        isMarkingMailRead = true
        dockController.setMailMarkReadBusy(true)

        Task { [weak self] in
            guard let self else { return }
            do {
                let res = try await self.client.markMailThreadRead(
                    threadId: notice.threadId,
                    messageId: notice.messageId,
                    waitForRemote: false
                )
                await MainActor.run {
                    self.isMarkingMailRead = false
                    self.dockController.setMailMarkReadBusy(false)
                    let nextUnread = max(0, res.badge.inboxUnread)
                    self.mailUnreadCount = nextUnread
                    self.latestUnreadMail = res.badge.latestUnread
                    self.dockController.updateMailBadge(
                        unreadCount: nextUnread,
                        latestMail: res.badge.latestUnread
                    )
                    self.refreshMenuStates()

                    if nextUnread == 0 || res.badge.latestUnread == nil {
                        self.dockController.dismissMailAlert()
                        self.dockController.triggerPetReaction(.jumping)
                        self.toast.show("✓ 已设为已读", duration: 2.0)
                    } else if let nextMail = res.badge.latestUnread, (notice.isManualPreview || notice.newCount > 1) {
                        let nextNotice = self.makeMailNotice(
                            from: nextMail,
                            unreadCount: nextUnread,
                            newCount: max(1, notice.newCount - 1),
                            isManualPreview: notice.isManualPreview
                        )
                        self.dockController.showNewMailAlert(
                            nextNotice,
                            duration: notice.isManualPreview ? 20.0 : 12.0
                        )
                        self.toast.show("✓ 已设为已读（还剩 \(nextUnread) 封未读）", duration: 2.2)
                    } else {
                        self.dockController.dismissMailAlert()
                        self.toast.show("✓ 已设为已读（还剩 \(nextUnread) 封未读）", duration: 2.2)
                    }
                }
            } catch {
                await MainActor.run {
                    self.isMarkingMailRead = false
                    self.dockController.setMailMarkReadBusy(false)
                    self.dockController.triggerPetReaction(.failed)
                    self.toast.show("设为已读失败：\(error.localizedDescription)", duration: 3.2)
                }
            }
        }
    }

    private func summonMailWorkspace(threadId: String = "") {
        if shouldRouteToNativeWindow {
            let fragment = ClipperConfig.mailWorkspaceFragment(threadId: threadId)
            workspaceWindowController.show(fragment: fragment)
            Task { [weak self] in await self?.client.notifyFocusMailTab(threadId: threadId) }
            return
        }
        let port = config.port
        Task { [weak self] in
            guard let self else { return }
            await self.client.notifyFocusMailTab(threadId: threadId)
            let focusedExisting = await Task.detached(priority: .userInitiated) {
                SourceDetector.focusExistingWorkspaceTab(port: port)
            }.value
            if focusedExisting { return }

            if let loginURL = self.config.discoverLoginURL() {
                let targetURL = self.config.webMailWorkspaceURL(loginURL: loginURL, threadId: threadId)
                _ = await MainActor.run { NSWorkspace.shared.open(targetURL) }
                return
            }
            self.toast.show("未检测到运行中的工作台（127.0.0.1:\(port)）", duration: 2.4)
        }
    }

    // MARK: - Native Floating Dock Recording Flow

    private func startRecordingFromDock(mode: RecordingMode) {
        if recorder.snapshot().state != .idle {
            toast.show("当前已有会议正在录音")
            return
        }
        warnedSystemSilent = false
        Task { [weak self] in
            guard let self else { return }
            let meetingId: String
            let outputDir: URL
            if let remote = try? await self.client.startNativeMeeting(mode: mode.rawValue) {
                meetingId = remote.meetingId
                outputDir = URL(fileURLWithPath: remote.outputDir, isDirectory: true)
            } else {
                // Offline fallback: still record safely to local meetings dir
                meetingId = "meeting-\(UUID().uuidString.lowercased())"
                outputDir = self.config.fallbackMeetingsDirURL
                    .appendingPathComponent(meetingId, isDirectory: true)
                    .appendingPathComponent("raw", isDirectory: true)
            }

            do {
                let snap = try self.recorder.start(meetingId: meetingId, mode: mode, outputDir: outputDir)
                await MainActor.run {
                    self.activeNativeMeetingId = meetingId
                    self.dockController.update(snapshot: snap)
                    self.refreshMenuStates()
                    self.toast.show("● 已开始会议录音（\(mode.label)模式）")
                }
            } catch {
                await MainActor.run {
                    self.dockController.triggerPetReaction(.failed)
                    self.toast.show("无法开始录音：\(error.localizedDescription)", duration: 3.6)
                }
            }
        }
    }

    private func togglePauseRecording() {
        let cur = recorder.snapshot()
        do {
            if cur.state == .recording {
                _ = try recorder.pause()
                toast.show("❚❚ 已暂停会议录音")
            } else if cur.state == .paused {
                _ = try recorder.resume()
                toast.show("▶ 已继续会议录音")
            }
        } catch {
            toast.show(error.localizedDescription)
        }
    }

    private func stopRecordingFromDock() {
        guard recorder.snapshot().state != .idle else { return }
        do {
            let result = try recorder.stop()
            activeNativeMeetingId = ""
            toast.show("正在压制并归档录音…", duration: 2.2)
            Task { [weak self] in
                guard let self else { return }
                do {
                    let res = try await self.client.stopNativeMeeting(
                        meetingId: result.meetingId,
                        micPath: result.micPath,
                        systemPath: result.systemPath,
                        durationMs: result.durationMs
                    )
                    let locLabel = res.audioLocation == "external" ? "已直存外置盘" : "已暂存本机（插盘自动迁移）"
                    await MainActor.run {
                        self.toast.show("✓ 录音已保存（\(locLabel)），点击工作台即可转写", duration: 3.4)
                    }
                } catch {
                    await MainActor.run {
                        self.toast.show("录音原始音轨已保存在本地（同步工作台失败：\(error.localizedDescription)）", duration: 3.6)
                    }
                }
            }
        } catch {
            toast.show("停止录音失败：\(error.localizedDescription)")
        }
    }

    private func submitMarkerFromDock(_ text: String) {
        let snap = recorder.snapshot()
        let mid = !snap.meetingId.isEmpty ? snap.meetingId : activeNativeMeetingId
        guard !mid.isEmpty else {
            toast.show("请先开始一场会议录音")
            return
        }
        Task { [weak self] in
            guard let self else { return }
            do {
                try await self.client.addNativeMeetingMarker(meetingId: mid, text: text, timeMs: snap.elapsedMs)
                await MainActor.run {
                    let sec = snap.elapsedMs / 1000
                    let mm = sec / 60
                    let ss = sec % 60
                    self.toast.show(String(format: "⚑ 已打标记 [%02d:%02d] %@", mm, ss, text))
                }
            } catch {
                await MainActor.run {
                    self.toast.show("时间标记保存失败：\(error.localizedDescription)")
                }
            }
        }
    }

    private func startDockRefreshTimer() {
        dockRefreshTimer?.invalidate()
        dockRefreshTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            guard let self else { return }
            let snap = self.recorder.snapshot()
            if snap.state != .idle {
                self.dockController.update(snapshot: snap)
                if snap.systemSilentWarning && !self.warnedSystemSilent {
                    self.warnedSystemSilent = true
                    self.toast.show("系统音频轨道静音：若在开线上会议，请在「系统设置 → 屏幕与系统音频录制」勾选 Siling", duration: 4.5)
                }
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
        // Never auto-terminate while actively recording a meeting!
        if recorder.snapshot().state != .idle {
            missedHealthChecks = 0
            return
        }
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

        if !everObservedWorkspaceAlive && Date().timeIntervalSince(launchDate) < 15.0 {
            return
        }

        missedHealthChecks += 1
        if missedHealthChecks >= 3 {
            logDiagnostic("lifecycle watchdog terminating app: portAlive=\(portAlive) pidAlive=\(pidAlive) boundDshPid=\(pidToCheck.map(String.init) ?? "nil") missed=\(missedHealthChecks)", sync: true)
            NSApp.terminate(nil)
        }
    }

    // MARK: - Native macOS Application Menu Bar (for WKWebView Editing & Shortcuts)

    private func setupApplicationMenuBar() {
        let mainMenu = NSMenu(title: "MainMenu")

        // 1. App Menu
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "Siling")
        appMenu.addItem(withTitle: "关于 Siling", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        let prefsItem = NSMenuItem(title: "Siling 设置…", action: #selector(openPreferencesAction), keyEquivalent: ",")
        prefsItem.target = self
        appMenu.addItem(prefsItem)
        appMenu.addItem(.separator())
        let restartSvcAppItem = NSMenuItem(title: "重启后台服务（API + DSH）", action: #selector(restartBackendMenuAction), keyEquivalent: "")
        restartSvcAppItem.target = self
        appMenu.addItem(restartSvcAppItem)
        let openInBrowserAppItem = NSMenuItem(title: "在默认浏览器中打开当前页", action: #selector(openCurrentInBrowserAction), keyEquivalent: "B")
        openInBrowserAppItem.keyEquivalentModifierMask = [.command, .shift]
        openInBrowserAppItem.target = self
        appMenu.addItem(openInBrowserAppItem)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 Siling", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthersItem = NSMenuItem(title: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthersItem.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(hideOthersItem)
        appMenu.addItem(withTitle: "全部显示", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        let quitAppItem = NSMenuItem(title: "退出 Siling", action: #selector(quitAction), keyEquivalent: "q")
        quitAppItem.target = self
        appMenu.addItem(quitAppItem)
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        // 2. File / Workspace Menu
        let fileMenuItem = NSMenuItem()
        let fileMenu = NSMenu(title: "工作区")
        let wsAgents = NSMenuItem(title: "Agent 工作台", action: #selector(switchToAgentsMenuAction), keyEquivalent: "1")
        wsAgents.target = self
        fileMenu.addItem(wsAgents)
        let wsLibrary = NSMenuItem(title: "Library（研究与知识库）", action: #selector(switchToLibraryMenuAction), keyEquivalent: "2")
        wsLibrary.target = self
        fileMenu.addItem(wsLibrary)
        let wsPersonal = NSMenuItem(title: "个人管家", action: #selector(switchToPersonalMenuAction), keyEquivalent: "3")
        wsPersonal.target = self
        fileMenu.addItem(wsPersonal)
        let wsMail = NSMenuItem(title: "邮件工作台", action: #selector(switchToMailMenuAction), keyEquivalent: "4")
        wsMail.target = self
        fileMenu.addItem(wsMail)
        fileMenu.addItem(.separator())
        let hibernateItem = NSMenuItem(title: "休眠主窗口（释放 WebKit 内存）", action: #selector(hibernateWorkspaceAction), keyEquivalent: "w")
        hibernateItem.keyEquivalentModifierMask = [.command, .option]
        hibernateItem.target = self
        fileMenu.addItem(hibernateItem)
        fileMenu.addItem(withTitle: "关闭窗口（保留后台）", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        fileMenuItem.submenu = fileMenu
        mainMenu.addItem(fileMenuItem)

        // 3. Edit Menu (essential for native Cmd+C/V/X/A/Z in WKWebView, Milkdown & CodeMirror)
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = NSMenuItem(title: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        let pastePlainItem = NSMenuItem(title: "粘贴并匹配样式", action: #selector(NSTextView.pasteAsPlainText(_:)), keyEquivalent: "V")
        pastePlainItem.keyEquivalentModifierMask = [.command, .option, .shift]
        editMenu.addItem(pastePlainItem)
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        // 4. View Menu
        let viewMenuItem = NSMenuItem()
        let viewMenu = NSMenu(title: "显示")
        let reloadItem = NSMenuItem(title: "刷新页面", action: #selector(reloadWorkspaceAction), keyEquivalent: "r")
        reloadItem.target = self
        viewMenu.addItem(reloadItem)
        let forceReloadItem = NSMenuItem(title: "强制重新认证并刷新", action: #selector(forceReloadWorkspaceAction), keyEquivalent: "R")
        forceReloadItem.keyEquivalentModifierMask = [.command, .shift]
        forceReloadItem.target = self
        viewMenu.addItem(forceReloadItem)
        viewMenu.addItem(.separator())
        let zoomInItem = NSMenuItem(title: "放大", action: #selector(zoomInWorkspaceAction), keyEquivalent: "+")
        zoomInItem.target = self
        viewMenu.addItem(zoomInItem)
        let zoomOutItem = NSMenuItem(title: "缩小", action: #selector(zoomOutWorkspaceAction), keyEquivalent: "-")
        zoomOutItem.target = self
        viewMenu.addItem(zoomOutItem)
        let zoomResetItem = NSMenuItem(title: "实际大小", action: #selector(resetZoomWorkspaceAction), keyEquivalent: "0")
        zoomResetItem.target = self
        viewMenu.addItem(zoomResetItem)
        viewMenu.addItem(.separator())
        let fullScreenItem = NSMenuItem(title: "进入全屏", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullScreenItem.keyEquivalentModifierMask = [.command, .control]
        viewMenu.addItem(fullScreenItem)
        viewMenuItem.submenu = viewMenu
        mainMenu.addItem(viewMenuItem)

        // 5. Window Menu
        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(.separator())
        let showMainItem = NSMenuItem(title: "显示主工作台窗口", action: #selector(openWorkspaceWindowAction), keyEquivalent: "")
        showMainItem.target = self
        windowMenu.addItem(showMainItem)
        windowMenu.addItem(withTitle: "前置全部窗口", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    // MARK: - Status Bar Menu

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem.button {
            if let img = NSImage(systemSymbolName: "waveform.and.mic", accessibilityDescription: "Library 助手")
                ?? NSImage(systemSymbolName: "scissors", accessibilityDescription: "Library 助手") {
                img.isTemplate = true
                button.image = img
            } else {
                button.title = "Lib"
            }
            button.toolTip = "Library 桌面悬浮助手（会议双轨录音 + 随手剪藏）"
        }

        let menu = NSMenu()

        statusInfoItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        statusInfoItem.isEnabled = false
        menu.addItem(statusInfoItem)

        menu.addItem(.separator())

        workspaceWindowMenuItem = NSMenuItem(title: "打开 Siling 主窗口", action: #selector(openWorkspaceWindowAction), keyEquivalent: "")
        workspaceWindowMenuItem.target = self
        menu.addItem(workspaceWindowMenuItem)

        let statusPrefsItem = NSMenuItem(title: "Siling 设置…（通用 / 桌宠 / 快捷键 / 服务）", action: #selector(openPreferencesAction), keyEquivalent: ",")
        statusPrefsItem.target = self
        menu.addItem(statusPrefsItem)

        let statusShortcutsItem = NSMenuItem(title: "快捷键管理…", action: #selector(openShortcutsSettingsAction), keyEquivalent: "")
        statusShortcutsItem.target = self
        menu.addItem(statusShortcutsItem)

        let statusRestartItem = NSMenuItem(title: "重启后台服务（API + DSH）", action: #selector(restartBackendMenuAction), keyEquivalent: "")
        statusRestartItem.target = self
        menu.addItem(statusRestartItem)

        menu.addItem(.separator())

        dockToggleItem = NSMenuItem(title: "显示桌面悬浮栏（宠物 + 录音 + 划词）", action: #selector(toggleFloatingDockAction), keyEquivalent: "")
        dockToggleItem.target = self
        menu.addItem(dockToggleItem)

        let petSubmenu = NSMenu(title: "桌面宠物")
        petEnabledMenuItem = NSMenuItem(title: "启用桌面宠物（乐正绫 / Codex 规范）", action: #selector(togglePetEnabledFromMenu), keyEquivalent: "")
        petEnabledMenuItem.target = self
        petSubmenu.addItem(petEnabledMenuItem)

        petFollowCursorMenuItem = NSMenuItem(title: "视线跟随鼠标（16 方向）", action: #selector(togglePetFollowCursorFromMenu), keyEquivalent: "")
        petFollowCursorMenuItem.target = self
        petSubmenu.addItem(petFollowCursorMenuItem)

        petRoamMenuItem = NSMenuItem(title: "桌面自由巡逻", action: #selector(togglePetRoamFromMenu), keyEquivalent: "")
        petRoamMenuItem.target = self
        petSubmenu.addItem(petRoamMenuItem)

        petEdgeSnapMenuItem = NSMenuItem(title: "拖到屏幕边缘自动吸附", action: #selector(togglePetEdgeSnapFromMenu), keyEquivalent: "")
        petEdgeSnapMenuItem.target = self
        petSubmenu.addItem(petEdgeSnapMenuItem)

        petIdleActionsMenuItem = NSMenuItem(title: "空闲偶发趣味动作", action: #selector(togglePetIdleActionsFromMenu), keyEquivalent: "")
        petIdleActionsMenuItem.target = self
        petSubmenu.addItem(petIdleActionsMenuItem)

        let restSubmenu = NSMenu(title: "定时休息提醒")
        petRestReminderMenuItem = NSMenuItem(title: "开启定时休息提醒", action: #selector(togglePetRestReminderFromMenu), keyEquivalent: "")
        petRestReminderMenuItem.target = self
        restSubmenu.addItem(petRestReminderMenuItem)
        let openRestDrawerMenuItem = NSMenuItem(title: "在悬浮窗设置倒计时…", action: #selector(openPetRestDrawerFromMenu), keyEquivalent: "")
        openRestDrawerMenuItem.target = self
        restSubmenu.addItem(openRestDrawerMenuItem)
        restSubmenu.addItem(.separator())
        petRestModeMenuItems.removeAll()
        for mode in [PetRestReminderMode.bubble, .aggressive] {
            let title = (mode == .aggressive)
                ? "模式：居中督促（桌面中央 + 倒计时弹窗）"
                : "模式：轻量气泡（原位动画提示）"
            let it = NSMenuItem(title: title, action: #selector(selectPetRestModeFromMenu(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = mode.rawValue
            restSubmenu.addItem(it)
            petRestModeMenuItems[mode.rawValue] = it
        }
        let breakSubmenu = NSMenu(title: "居中休息时长")
        petRestBreakDurationMenuItems.removeAll()
        for mins in PetRestReminderScheduler.presetBreakDurationMinutes {
            let suffix = (mins == ClipperConfig.defaultPetRestBreakDurationMinutes) ? "（推荐）" : ""
            let it = NSMenuItem(title: "休息 \(mins) 分钟\(suffix)", action: #selector(selectPetRestBreakDurationFromMenu(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = mins
            breakSubmenu.addItem(it)
            petRestBreakDurationMenuItems[mins] = it
        }
        let breakRoot = NSMenuItem(title: "居中休息时长", action: nil, keyEquivalent: "")
        breakRoot.submenu = breakSubmenu
        restSubmenu.addItem(breakRoot)

        let aggActionSubmenu = NSMenu(title: "居中提醒动作")
        petRestActionMenuItems.removeAll()
        let autoActionItem = NSMenuItem(title: "跟随提醒风格（傲娇 / 温柔 / 随机）", action: #selector(selectPetRestAggressiveActionFromMenu(_:)), keyEquivalent: "")
        autoActionItem.target = self
        autoActionItem.representedObject = ClipperConfig.defaultPetRestAggressiveAction
        aggActionSubmenu.addItem(autoActionItem)
        petRestActionMenuItems[ClipperConfig.defaultPetRestAggressiveAction] = autoActionItem
        aggActionSubmenu.addItem(.separator())
        for (title, actionId) in [
            ("提醒休息（傲娇）", "rest-reminder-tsundere"),
            ("提醒休息（温柔）", "rest-reminder"),
            ("唱跳", "sing-dance"),
            ("弹吉他", "play-guitar"),
            ("写歌", "write-song"),
            ("给粉丝写信", "write-letter"),
            ("挥手打招呼", "waving"),
            ("开心跳", "jumping"),
        ] {
            let it = NSMenuItem(title: title, action: #selector(selectPetRestAggressiveActionFromMenu(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = actionId
            aggActionSubmenu.addItem(it)
            petRestActionMenuItems[actionId] = it
        }
        let aggActionRoot = NSMenuItem(title: "居中提醒动作", action: nil, keyEquivalent: "")
        aggActionRoot.submenu = aggActionSubmenu
        restSubmenu.addItem(aggActionRoot)

        restSubmenu.addItem(.separator())
        petRestStyleMenuItems.removeAll()
        for style in [PetRestReminderStyle.tsundere, .gentle, .random] {
            let it = NSMenuItem(title: "风格：\(style.label)", action: #selector(selectPetRestStyleFromMenu(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = style.rawValue
            restSubmenu.addItem(it)
            petRestStyleMenuItems[style.rawValue] = it
        }
        restSubmenu.addItem(.separator())
        petRestIntervalMenuItems.removeAll()
        for mins in PetRestReminderScheduler.presetIntervalMinutes {
            let suffix = (mins == ClipperConfig.defaultPetRestReminderIntervalMinutes) ? "（推荐）" : ""
            let it = NSMenuItem(title: "每隔 \(mins) 分钟\(suffix)", action: #selector(selectPetRestIntervalFromMenu(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = mins
            restSubmenu.addItem(it)
            petRestIntervalMenuItems[mins] = it
        }
        restSubmenu.addItem(.separator())
        let previewAggressiveMenuItem = NSMenuItem(title: "立即试看：居中督促（过场动画 + 倒计时弹窗）", action: #selector(previewPetRestAggressiveFromMenu), keyEquivalent: "")
        previewAggressiveMenuItem.target = self
        restSubmenu.addItem(previewAggressiveMenuItem)
        let previewTsundereMenuItem = NSMenuItem(title: "立即试看：傲娇提醒休息", action: #selector(previewPetRestTsundereFromMenu), keyEquivalent: "")
        previewTsundereMenuItem.target = self
        restSubmenu.addItem(previewTsundereMenuItem)
        let previewGentleMenuItem = NSMenuItem(title: "立即试看：温柔端茶休息", action: #selector(previewPetRestGentleFromMenu), keyEquivalent: "")
        previewGentleMenuItem.target = self
        restSubmenu.addItem(previewGentleMenuItem)
        let resetRestMenuItem = NSMenuItem(title: "重新开始休息计时", action: #selector(resetPetRestReminderFromMenu), keyEquivalent: "")
        resetRestMenuItem.target = self
        restSubmenu.addItem(resetRestMenuItem)
        petRestReminderRootMenuItem = NSMenuItem(title: "定时休息提醒", action: nil, keyEquivalent: "")
        petRestReminderRootMenuItem.submenu = restSubmenu
        petSubmenu.addItem(petRestReminderRootMenuItem)

        petSubmenu.addItem(.separator())
        for (title, actionId) in [
            ("唱跳", "sing-dance"),
            ("弹吉他（释天）", "play-guitar"),
            ("写歌", "write-song"),
            ("给粉丝写信", "write-letter"),
            ("提醒休息（傲娇）", "rest-reminder-tsundere"),
            ("提醒休息（温柔）", "rest-reminder"),
        ] {
            let item = NSMenuItem(title: title, action: #selector(triggerPetExtraActionFromMenu(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = actionId
            petSubmenu.addItem(item)
        }
        petSubmenu.addItem(.separator())
        let dockLeftItem = NSMenuItem(title: "吸附到左边缘", action: #selector(dockPetLeftFromMenu), keyEquivalent: "")
        dockLeftItem.target = self
        petSubmenu.addItem(dockLeftItem)
        let dockRightItem = NSMenuItem(title: "吸附到右边缘", action: #selector(dockPetRightFromMenu), keyEquivalent: "")
        dockRightItem.target = self
        petSubmenu.addItem(dockRightItem)
        let undockItem = NSMenuItem(title: "离开边缘回到桌面", action: #selector(undockPetFromMenu), keyEquivalent: "")
        undockItem.target = self
        petSubmenu.addItem(undockItem)

        petSubmenu.addItem(.separator())
        let waveItem = NSMenuItem(title: "挥手打招呼", action: #selector(triggerPetWaveFromMenu), keyEquivalent: "")
        waveItem.target = self
        petSubmenu.addItem(waveItem)
        let jumpItem = NSMenuItem(title: "开心跳一下", action: #selector(triggerPetJumpFromMenu), keyEquivalent: "")
        jumpItem.target = self
        petSubmenu.addItem(jumpItem)
        let openPetsDirItem = NSMenuItem(title: "打开自定义宠物目录（~/.siling-pets）…", action: #selector(openCustomPetsFolderFromMenu), keyEquivalent: "")
        openPetsDirItem.target = self
        petSubmenu.addItem(openPetsDirItem)

        let petRootItem = NSMenuItem(title: "桌面宠物", action: nil, keyEquivalent: "")
        petRootItem.submenu = petSubmenu
        menu.addItem(petRootItem)

        recordMenuItem = NSMenuItem(title: "开始会议双轨录音", action: #selector(toggleRecordMenuAction), keyEquivalent: "")
        recordMenuItem.target = self
        menu.addItem(recordMenuItem)

        let openMeetingItem = NSMenuItem(title: "打开工作台 · 会议语音页", action: #selector(openMeetingTabMenuAction), keyEquivalent: "")
        openMeetingItem.target = self
        menu.addItem(openMeetingItem)

        mailMenuItem = NSMenuItem(title: "打开工作台 · 邮件", action: #selector(openMailMenuAction), keyEquivalent: "")
        mailMenuItem.target = self
        menu.addItem(mailMenuItem)

        quickChatMenuItem = NSMenuItem(title: "打开随心聊浮窗", action: #selector(openQuickChatMenuAction), keyEquivalent: "")
        quickChatMenuItem.target = self
        menu.addItem(quickChatMenuItem)

        quickNoteMenuItem = NSMenuItem(title: "打开随手记浮窗", action: #selector(openQuickNoteMenuAction), keyEquivalent: "")
        quickNoteMenuItem.target = self
        menu.addItem(quickNoteMenuItem)

        launcherActionMenuItem = NSMenuItem(title: "打开快捷启动器：应用 / 文件 / 剪贴板", action: #selector(openLauncherMenuAction), keyEquivalent: "")
        launcherActionMenuItem.target = self
        menu.addItem(launcherActionMenuItem)

        clipHistActionMenuItem = NSMenuItem(title: "打开剪贴板历史", action: #selector(openClipboardHistoryMenuAction), keyEquivalent: "")
        clipHistActionMenuItem.target = self
        menu.addItem(clipHistActionMenuItem)

        screenshotActionMenuItem = NSMenuItem(title: "截屏直问 / 贴图置顶", action: #selector(captureScreenshotMenuAction), keyEquivalent: "")
        screenshotActionMenuItem.target = self
        menu.addItem(screenshotActionMenuItem)

        pinClipboardActionMenuItem = NSMenuItem(title: "贴图置顶剪贴板最新内容", action: #selector(pinClipboardMenuAction), keyEquivalent: "")
        pinClipboardActionMenuItem.target = self
        menu.addItem(pinClipboardActionMenuItem)

        menu.addItem(.separator())

        summonClipMenuItem = NSMenuItem(title: "打开工作台 · 随手剪藏", action: #selector(summonWorkbenchAction), keyEquivalent: "")
        summonClipMenuItem.target = self
        menu.addItem(summonClipMenuItem)

        clipSelMenuItem = NSMenuItem(title: "静默收集当前划词", action: #selector(clipSelectionAction), keyEquivalent: "")
        clipSelMenuItem.target = self
        menu.addItem(clipSelMenuItem)

        clipBoardMenuItem = NSMenuItem(title: "收集当前剪贴板内容（免权限）", action: #selector(clipClipboardAction), keyEquivalent: "")
        clipBoardMenuItem.target = self
        menu.addItem(clipBoardMenuItem)

        menu.addItem(.separator())

        let modeMenu = NSMenu(title: "唤出方式")
        openNativeModeItem = NSMenuItem(title: "原生 Mac 窗口（系统 WebKit，省内存）", action: #selector(selectNativeMode), keyEquivalent: "")
        openNativeModeItem.target = self
        modeMenu.addItem(openNativeModeItem)
        openWebModeItem = NSMenuItem(title: "默认浏览器 Web 工作台（复用已有标签页）", action: #selector(selectWebMode), keyEquivalent: "")
        openWebModeItem.target = self
        modeMenu.addItem(openWebModeItem)
        openPanelModeItem = NSMenuItem(title: "独立轻量悬浮窗（仅剪藏，可跨全屏）", action: #selector(selectPanelMode), keyEquivalent: "")
        openPanelModeItem.target = self
        modeMenu.addItem(openPanelModeItem)

        let modeRoot = NSMenuItem(title: "唤出方式", action: nil, keyEquivalent: "")
        modeRoot.submenu = modeMenu
        menu.addItem(modeRoot)

        hotkeysMenuItem = NSMenuItem(title: "启用剪藏全局快捷键（⌥S 随心聊 / ⌥C / ⌥X / ⌥V）", action: #selector(toggleHotkeys), keyEquivalent: "")
        hotkeysMenuItem.target = self
        menu.addItem(hotkeysMenuItem)

        launcherEnabledMenuItem = NSMenuItem(title: "启用快捷启动器热键（⌥Space 检索 / ⌥A 剪贴板）", action: #selector(toggleLauncherEnabled), keyEquivalent: "")
        launcherEnabledMenuItem.target = self
        menu.addItem(launcherEnabledMenuItem)

        screenshotHotkeysMenuItem = NSMenuItem(title: "启用截屏与贴图热键（F1 截屏 / F3 贴图）", action: #selector(toggleScreenshotHotkeysEnabled), keyEquivalent: "")
        screenshotHotkeysMenuItem.target = self
        menu.addItem(screenshotHotkeysMenuItem)

        clipboardHistoryMenuItem = NSMenuItem(title: "开启后台剪贴板历史记录", action: #selector(toggleClipboardHistoryEnabled), keyEquivalent: "")
        clipboardHistoryMenuItem.target = self
        menu.addItem(clipboardHistoryMenuItem)

        mailNotifyMenuItem = NSMenuItem(title: "悬浮栏新邮件提醒", action: #selector(toggleMailNotifications), keyEquivalent: "")
        mailNotifyMenuItem.target = self
        menu.addItem(mailNotifyMenuItem)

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

        let openPanelNowItem = NSMenuItem(title: "临时打开独立剪藏浮窗", action: #selector(openFloatingPanelAction), keyEquivalent: "")
        openPanelNowItem.target = self
        menu.addItem(openPanelNowItem)

        menu.addItem(.separator())

        permissionMenuItem = NSMenuItem(title: "辅助功能权限检查…", action: #selector(requestAccessibilityPermission), keyEquivalent: "")
        permissionMenuItem.target = self
        menu.addItem(permissionMenuItem)

        resetPermissionMenuItem = NSMenuItem(title: "修复辅助功能失效（清除旧签名缓存并重授权）…", action: #selector(resetAndRequestAccessibilityPermission), keyEquivalent: "")
        resetPermissionMenuItem.target = self
        menu.addItem(resetPermissionMenuItem)

        let revealAppItem = NSMenuItem(title: "在访达中显示 Siling.app", action: #selector(revealAppInFinderAction), keyEquivalent: "")
        revealAppItem.target = self
        menu.addItem(revealAppItem)

        let audioPermItem = NSMenuItem(title: "打开系统音频 / 麦克风权限设置 ↗", action: #selector(openAudioPrivacySettings), keyEquivalent: "")
        audioPermItem.target = self
        menu.addItem(audioPermItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "退出 Siling", action: #selector(quitAction), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        menu.delegate = self
        statusItem.menu = menu
    }

    private func logDiagnostic(_ message: String, sync: Bool = false) {
        let timestamp = ISO8601DateFormatter().string(from: Date())
        let line = "[\(timestamp)] \(message)\n"
        let writeBlock = {
            // Write under ~/Library/Logs rather than ~/Documents/... so diagnostic logging
            // never triggers a blocking macOS Documents-folder TCC prompt on the main thread.
            let logURL = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Logs/Siling/siling.log")
            try? FileManager.default.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            guard let data = line.data(using: .utf8) else { return }
            let fm = FileManager.default
            if let attrs = try? fm.attributesOfItem(atPath: logURL.path),
               let size = attrs[.size] as? NSNumber,
               size.int64Value >= 1_048_576 {
                let prevURL = logURL.deletingLastPathComponent().appendingPathComponent("siling.log.prev")
                try? fm.removeItem(at: prevURL)
                try? fm.moveItem(at: logURL, to: prevURL)
            }
            if fm.fileExists(atPath: logURL.path),
               let handle = try? FileHandle(forWritingTo: logURL) {
                defer { try? handle.close() }
                _ = try? handle.seekToEnd()
                try? handle.write(contentsOf: data)
            } else {
                try? data.write(to: logURL)
            }
        }
        if sync {
            diagnosticLogQueue.sync(execute: writeBlock)
        } else {
            diagnosticLogQueue.async(execute: writeBlock)
        }
    }

    private func refreshMenuStates() {
        let snap = recorder.snapshot()
        let isRec = snap.state != .idle
        let modeDesc = config.followDshLifecycle ? "跟随工作台退出" : (config.launchAtLogin ? "独立应用 · 开机自启" : "独立桌面应用")
        statusInfoItem.title = isRec
            ? "● 正在会议录音 · 127.0.0.1:\(config.port)"
            : "Siling · 127.0.0.1:\(config.port) · \(modeDesc)"
        workspaceWindowMenuItem?.title = workspaceWindowController.isVisible
            ? "前置 Siling 主窗口"
            : "打开 Siling 主窗口"
        dockToggleItem.state = dockController.isVisible ? .on : .off
        petEnabledMenuItem?.state = config.petEnabled ? .on : .off
        petFollowCursorMenuItem?.state = config.petFollowCursor ? .on : .off
        petRoamMenuItem?.state = config.petRoamEnabled ? .on : .off
        petEdgeSnapMenuItem?.state = config.petEdgeSnapEnabled ? .on : .off
        petIdleActionsMenuItem?.state = config.petIdleActionsEnabled ? .on : .off
        petRestReminderMenuItem?.state = config.petRestReminderEnabled ? .on : .off
        petRestReminderRootMenuItem?.title = config.petRestReminderEnabled
            ? "定时休息提醒（每 \(config.petRestReminderIntervalMinutes) 分钟 · \(PetRestReminderMode.parse(config.petRestReminderMode).shortLabel)）"
            : "定时休息提醒（已关闭）"
        for (mins, item) in petRestIntervalMenuItems {
            item.state = (config.petRestReminderEnabled && config.petRestReminderIntervalMinutes == mins) ? .on : .off
        }
        for (rawStyle, item) in petRestStyleMenuItems {
            item.state = (config.petRestReminderStyle == rawStyle) ? .on : .off
        }
        for (rawMode, item) in petRestModeMenuItems {
            item.state = (config.petRestReminderMode == rawMode) ? .on : .off
        }
        for (mins, item) in petRestBreakDurationMenuItems {
            item.state = (config.petRestBreakDurationMinutes == mins) ? .on : .off
        }
        let normAggAction = ClipperConfig.normalizeRestAggressiveAction(config.petRestAggressiveAction)
        for (rawAct, item) in petRestActionMenuItems {
            item.state = (normAggAction == rawAct) ? .on : .off
        }
        recordMenuItem.title = isRec ? "■ 停止当前会议录音" : "● 开始会议双轨录音"
        mailMenuItem?.title = mailUnreadCount > 0 ? "打开工作台 · 邮件（\(mailUnreadCount) 封未读）" : "打开工作台 · 邮件"
        openNativeModeItem?.state = config.openMode == "native" ? .on : .off
        openWebModeItem.state = config.openMode == "web" ? .on : .off
        openPanelModeItem.state = config.openMode == "panel" ? .on : .off
        hotkeysMenuItem.state = config.hotkeysEnabled ? .on : .off
        launcherEnabledMenuItem?.state = config.launcherEnabled ? .on : .off
        screenshotHotkeysMenuItem?.state = config.screenshotHotkeysEnabled ? .on : .off
        let fmtHint: (HotKeyActionID, String) -> String = { [config] id, base in
            let hint = config!.hotKeyHint(for: id)
            return hint.isEmpty ? base : "\(base)（\(hint)）"
        }
        quickChatMenuItem?.title = fmtHint(.quickChatWithSelection, "打开随心聊浮窗")
        quickNoteMenuItem?.title = fmtHint(.toggleQuickNote, "打开随手记浮窗")
        launcherActionMenuItem?.title = fmtHint(.toggleLauncher, "打开快捷启动器：应用 / 文件 / 剪贴板")
        clipHistActionMenuItem?.title = fmtHint(.openClipboardHistory, "打开剪贴板历史")
        screenshotActionMenuItem?.title = fmtHint(.captureScreenshot, "截屏直问 / 贴图置顶")
        pinClipboardActionMenuItem?.title = fmtHint(.pinClipboardImage, "贴图置顶剪贴板最新内容")
        summonClipMenuItem?.title = fmtHint(.summonWorkbench, "打开工作台 · 随手剪藏")
        clipSelMenuItem?.title = fmtHint(.clipSelection, "静默收集当前划词")
        let clipBoardHint = config.hotKeyHint(for: .clipClipboard)
        clipBoardMenuItem?.title = clipBoardHint.isEmpty ? "收集当前剪贴板内容（免权限）" : "收集当前剪贴板内容（\(clipBoardHint)，免权限）"
        hotkeysMenuItem.title = "启用剪藏全局快捷键"
        launcherEnabledMenuItem?.title = "启用快捷启动器全局热键"
        screenshotHotkeysMenuItem?.title = "启用截屏与贴图全局热键"
        clipboardHistoryMenuItem?.state = config.clipboardHistoryEnabled ? .on : .off
        mailNotifyMenuItem?.state = config.mailNotificationsEnabled ? .on : .off
        followDshMenuItem.state = config.followDshLifecycle ? .on : .off
        onTopMenuItem.state = config.alwaysOnTop ? .on : .off
        port3081Item.state = config.port == 3081 ? .on : .off
        port3082Item.state = config.port == 3082 ? .on : .off

        let trusted = AXIsProcessTrusted()
        lastKnownAccessibilityTrusted = trusted
        if let button = statusItem?.button {
            if isRec {
                button.title = " ●"
            } else if mailUnreadCount > 0 {
                button.title = mailUnreadCount > 99 ? " 99+" : " \(mailUnreadCount)"
            } else {
                button.title = ""
            }
        }
        permissionMenuItem.title = trusted
            ? "辅助功能权限：已授权 ✓（一键划词可用）"
            : "打开「辅助功能」设置勾选 Siling（解锁一键划词）↗"
        resetPermissionMenuItem?.isHidden = trusted
    }

    private func persistConfig() {
        client.updateConfig(config)
        try? config.save()
        refreshMenuStates()
    }

    // MARK: - Existing Quick Clip Flow (preserved intact)

    private func handleHotKey(_ action: HotKeyAction) {
        switch action {
        case .clipSelection:
            captureSelectionAndSend()
        case .summonWorkbench:
            summonWorkbench()
        case .clipClipboard:
            captureClipboardNow()
        case .quickChatWithSelection:
            openQuickChatWithSelection()
        case .toggleQuickNote:
            openQuickNoteFromTrigger()
        case .toggleLauncher:
            toggleQuickLauncher(tab: .all, source: .hotkey)
        case .openClipboardHistory:
            toggleQuickLauncher(tab: .clipboard, source: .hotkey)
        case .captureScreenshot:
            startScreenshotCapture()
        case .pinClipboardImage:
            if screenshotController.isActive {
                screenshotController.triggerPinFromHotKey()
            } else {
                pinClipboardImageAction()
            }
        }
    }

    // MARK: - Visual Upstream: Low-Latency Screenshot & Snipaste-Style Pinning (F1 / F3)

    private func startScreenshotCapture() {
        screenshotController.startCapture(autoDetectElements: config.screenshotAutoDetectElements)
    }

    private func pinClipboardImageAction() {
        pinnedImageManager.pinLatestFromClipboard(
            fallbackItem: clipboardStore.allItems().first,
            imageURLProvider: { [weak self] item in self?.clipboardStore.imageURL(for: item) }
        )
    }

    private func pinClipboardHistoryItemImage(_ item: ClipboardHistoryItem) {
        guard item.kind == .image, let url = clipboardStore.imageURL(for: item) else {
            toast.show("该图片文件已不可用", duration: 2.2)
            return
        }
        let origin = CapturedImageOrigin(
            appName: item.sourceAppName.isEmpty ? "剪贴板历史" : item.sourceAppName,
            bundleId: item.sourceBundleId
        )
        pinnedImageManager.pinImageFile(at: url, origin: origin)
    }

    private func handleScreenshotFinished(_ finishAction: ScreenshotFinishAction) {
        switch finishAction {
        case .pin(let img, let rect, let origin):
            // Show pinned image first for < 3ms zero-flicker latency, then write screenshot into clipboard
            pinnedImageManager.pin(cgImage: img, atScreenRect: rect, origin: origin)
            PinnedImageManager.copyImageToPasteboard(img)
        case .askQuickChat(let img, _, let origin):
            PinnedImageManager.copyImageToPasteboard(img)
            openQuickChatWithImage(img, origin: origin)
        case .sendToClip(let img, _, let origin):
            PinnedImageManager.copyImageToPasteboard(img)
            sendImageToQuickClip(img, origin: origin)
        case .copy(let img, _):
            PinnedImageManager.copyImageToPasteboard(img)
            toast.show("✓ 截图已复制到剪贴板（按 F3 可随时贴图置顶）", duration: 2.0)
        case .save(let img, _):
            if PinnedImageManager.saveImageWithDialog(img) {
                PinnedImageManager.copyImageToPasteboard(img)
                toast.show("✓ 截图已保存并复制到剪贴板", duration: 2.0)
            }
        case .copiedColorHex(let hex):
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(hex, forType: .string)
            toast.show("✓ 已复制色值 \(hex)", duration: 1.8)
        }
    }

    private func openQuickChatWithImage(_ image: CGImage, origin: CapturedImageOrigin) {
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let pngData = ScreenshotStaging.encodePNG(image) else {
                DispatchQueue.main.async {
                    self?.toast.show("截图编码失败", duration: 2.2)
                }
                return
            }
            let base64 = "data:image/png;base64," + pngData.base64EncodedString()
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.dateFormat = "HHmmss"
            let name = "screenshot-\(formatter.string(from: Date())).png"
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.quickChatController.show(
                    nearDockFrame: dockFrame,
                    returningFocusTo: nil,
                    selectionHTML: "",
                    selectionText: "",
                    sourceApp: origin.appName.isEmpty ? "框选截屏" : origin.appName,
                    sourceBundleId: origin.bundleId,
                    windowTitle: origin.windowTitle,
                    attachSelection: true,
                    imageDataBase64: base64,
                    imageName: name,
                    imageMimeType: "image/png",
                    contextKind: "screenshot"
                )
            }
        }
    }

    private func sendImageToQuickClip(_ image: CGImage, origin: CapturedImageOrigin) {
        let libRoot = config.libraryRoot
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let pngData = ScreenshotStaging.encodePNG(image) else {
                DispatchQueue.main.async {
                    self?.toast.show("截图编码失败", duration: 2.2)
                }
                return
            }
            do {
                let stagedURL = try ScreenshotStaging.saveStagedPNG(pngData, libraryRoot: libRoot, prefix: "shot")
                let ref = DroppedFileRef(path: stagedURL.path)
                let sourceCtx = SourceContext(
                    appName: origin.appName.isEmpty ? "框选截屏" : "\(origin.appName) · 截屏",
                    bundleId: origin.bundleId,
                    windowTitle: origin.windowTitle
                )
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.deliverDroppedFiles([ref], sourceCtx: sourceCtx)
                    if self.dockController.isVisible {
                        self.dockController.triggerPetReaction(.jumping, cycles: 1)
                    }
                }
            } catch {
                DispatchQueue.main.async {
                    self?.toast.show("保存截图失败：\(error.localizedDescription)", duration: 2.6)
                }
            }
        }
    }

    // MARK: - Quick Launcher & Clipboard History Flow (⌥Space / ⌥A / Dock)

    private func toggleQuickLauncher(tab: LauncherTab, source: LauncherTriggerSource) {
        let (frontApp, _) = SourceDetector.captureFrontmost()
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
        quickLauncherController.toggle(tab: tab, source: source, dockFrame: dockFrame, returningFocusTo: frontApp)
    }

    private func openQuickLauncher(tab: LauncherTab, source: LauncherTriggerSource) {
        let (frontApp, _) = SourceDetector.captureFrontmost()
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
        quickLauncherController.show(tab: tab, source: source, dockFrame: dockFrame, returningFocusTo: frontApp)
    }

    private func launchIndexedApp(_ app: IndexedApp) {
        let url = URL(fileURLWithPath: app.path)
        let openConfig = NSWorkspace.OpenConfiguration()
        openConfig.activates = true
        NSWorkspace.shared.openApplication(at: url, configuration: openConfig) { [weak self] _, error in
            if let error {
                DispatchQueue.main.async {
                    self?.toast.show("无法打开「\(app.displayName)」：\(error.localizedDescription)", duration: 2.8)
                }
            }
        }
    }

    private func openSearchedFile(_ file: FileSearchResult) {
        let url = URL(fileURLWithPath: file.path)
        if !NSWorkspace.shared.open(url) {
            toast.show("无法打开文件：\(file.name)", duration: 2.5)
        }
    }

    private func sendFileToQuickClipFromLauncher(_ file: FileSearchResult) {
        let ref = DroppedFileRef(path: file.path)
        let sourceCtx = SourceContext(
            appName: "快捷启动器",
            bundleId: Bundle.main.bundleIdentifier ?? "",
            windowTitle: file.parentDisplayPath
        )
        deliverDroppedFiles([ref], sourceCtx: sourceCtx)
        if dockController.isVisible {
            dockController.triggerPetReaction(.jumping, cycles: 1)
        }
    }

    private func pasteClipboardHistoryItem(
        _ item: ClipboardHistoryItem,
        plainTextOnly: Bool,
        autoPaste: Bool,
        targetApp: NSRunningApplication?,
        targetWindow: NSWindow?
    ) {
        let ok = clipboardStore.writeToPasteboard(item, plainTextOnly: plainTextOnly)
        guard ok else {
            toast.show("该条剪贴板内容无法写回（文件或图片可能已被清理）", duration: 2.6)
            return
        }
        clipboardStore.markUsed(id: item.id)

        guard autoPaste else {
            toast.show(plainTextOnly ? "已复制纯文本回剪贴板" : "已复制回剪贴板", duration: 1.8)
            return
        }

        // Case 1: Cursor was inside Siling's own window (main workspace or Quick Chat)
        // Native AppKit responder paste works even without macOS Accessibility permission!
        if let targetWindow, targetWindow.isVisible {
            targetWindow.makeKeyAndOrderFront(nil)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                let handled = NSApp.sendAction(#selector(NSText.paste(_:)), to: nil, from: nil)
                if !handled && AXIsProcessTrusted() {
                    SelectionCapturer.simulateCommandV()
                }
            }
            return
        }

        // Case 2: Cursor was inside an external application
        guard AXIsProcessTrusted() else {
            hotKeyManager.ensurePermissionMonitoring()
            if !hasPromptedAccessibilityThisSession {
                hasPromptedAccessibilityThisSession = true
                promptAccessibilityIfNeeded()
            }
            toast.show("已复制回剪贴板（请先按 ⌘V）；在「系统设置 → 辅助功能」勾选 Siling 后点击即可直接贴入文本框", duration: 3.8)
            return
        }

        guard let targetApp, !targetApp.isTerminated else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                SelectionCapturer.simulateCommandV()
            }
            return
        }

        if #available(macOS 14.0, *) {
            NSApp.yieldActivation(to: targetApp)
        }
        targetApp.activate()

        // Wait until macOS actually finishes activating targetApp before posting synthetic Cmd+V
        let targetPid = targetApp.processIdentifier
        let deadline = Date().addingTimeInterval(0.45)
        func waitUntilFrontmostAndPaste() {
            let currentPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
            if currentPid == targetPid || Date() >= deadline {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.045) {
                    SelectionCapturer.simulateCommandV()
                }
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.015) {
                waitUntilFrontmostAndPaste()
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.025) {
            waitUntilFrontmostAndPaste()
        }
    }

    private func sendClipboardItemToQuickClip(_ item: ClipboardHistoryItem) {
        let appName = item.sourceAppName.isEmpty ? "剪贴板历史" : item.sourceAppName
        let sourceCtx = SourceContext(appName: appName, bundleId: item.sourceBundleId)

        switch item.kind {
        case .files:
            let refs = item.filePaths.map { DroppedFileRef(path: $0) }
            deliverDroppedFiles(refs, sourceCtx: sourceCtx)
        case .image:
            if let url = clipboardStore.imageURL(for: item) {
                deliverDroppedFiles([DroppedFileRef(path: url.path)], sourceCtx: sourceCtx)
            } else {
                toast.show("图片文件已不可用，无法送入随手剪藏", duration: 2.5)
            }
        case .link, .text:
            let payload = CapturedClipPayload(
                html: item.htmlText ?? "",
                text: item.plainText,
                appName: appName,
                bundleId: item.sourceBundleId,
                windowTitle: "",
                url: item.urlString ?? ""
            )
            deliverClip(payload)
        }
    }

    private func sendClipboardItemToQuickChat(_ item: ClipboardHistoryItem, targetApp: NSRunningApplication?) {
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
        let text: String
        switch item.kind {
        case .files:
            text = item.filePaths.joined(separator: "\n")
        case .image:
            if let url = clipboardStore.imageURL(for: item),
               let imgData = try? Data(contentsOf: url), !imgData.isEmpty {
                let ext = url.pathExtension.lowercased()
                let mime = ext == "jpg" || ext == "jpeg" ? "image/jpeg" : (ext == "webp" ? "image/webp" : "image/png")
                let dataUri = "data:\(mime);base64," + imgData.base64EncodedString()
                quickChatController.show(
                    nearDockFrame: dockFrame,
                    returningFocusTo: targetApp,
                    selectionHTML: "",
                    selectionText: "",
                    sourceApp: item.sourceAppName.isEmpty ? "剪贴板历史" : item.sourceAppName,
                    sourceBundleId: item.sourceBundleId,
                    windowTitle: "",
                    attachSelection: true,
                    imageDataBase64: dataUri,
                    imageName: url.lastPathComponent,
                    imageMimeType: mime,
                    contextKind: "screenshot"
                )
                return
            }
            text = item.singleLinePreview
        case .link, .text:
            text = item.plainText
        }
        quickChatController.show(
            nearDockFrame: dockFrame,
            returningFocusTo: targetApp,
            selectionHTML: item.htmlText ?? "",
            selectionText: text,
            sourceApp: item.sourceAppName.isEmpty ? "剪贴板历史" : item.sourceAppName,
            sourceBundleId: item.sourceBundleId,
            windowTitle: "",
            attachSelection: !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        )
    }

    private func executeLauncherQuickAction(_ actionId: String, queryText: String, targetApp: NSRunningApplication?) {
        switch actionId {
        case "meeting-marker":
            if !queryText.isEmpty {
                submitMarkerFromDock(queryText)
            }
        case "quick-note":
            let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
            quickNoteController.show(nearDockFrame: dockFrame, returningFocusTo: targetApp, createNew: false)
        case "quick-chat":
            let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
            quickChatController.show(nearDockFrame: dockFrame, returningFocusTo: targetApp, attachSelection: false)
        case "capture-screenshot":
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                self?.startScreenshotCapture()
            }
        case "pin-clipboard":
            pinClipboardImageAction()
        case "open-agents":
            summonAgentsWorkspace()
        case "open-library":
            workspaceWindowController.switchWorkspace(fragment: "#workspace=library")
        case "open-personal":
            workspaceWindowController.switchWorkspace(fragment: "#workspace=personal")
        case "open-mail":
            summonMailWorkspace(threadId: latestUnreadMail?.threadId ?? "")
        case "open-clip":
            summonWorkbench()
        case "toggle-recording":
            toggleRecordMenuAction()
        case "open-settings":
            workspaceWindowController.openUnifiedSettings(tab: "general")
        default:
            break
        }
    }

    @discardableResult
    private func clearClipboardHistoryAction() -> Int {
        let removed = clipboardStore.clear(includePinned: false)
        quickLauncherController?.reloadIfVisible()
        toast.show(removed > 0 ? "已清空 \(removed) 条非置顶剪贴板历史" : "没有可清空的非置顶剪贴板记录", duration: 2.2)
        return removed
    }

    // MARK: - Quick Chat Flow (Entry A: Dock without context, Entry C: ⌥S with selection)

    private func openQuickChatFromDock() {
        let (frontApp, _) = SourceDetector.captureFrontmost()
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
        quickChatController.toggleFromDock(nearDockFrame: dockFrame, returningFocusTo: frontApp)
    }

    private func openQuickNoteFromTrigger() {
        let (frontApp, _) = SourceDetector.captureFrontmost()
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
        quickNoteController.toggle(nearDockFrame: dockFrame, returningFocusTo: frontApp)
    }

    private func summonScratchpadWorkspace(pageId: String = "") {
        let fragment = ClipperConfig.scratchpadWorkspaceFragment(pageId: pageId)
        quickNoteController.hide(restoreFocus: false)
        workspaceWindowController.show(fragment: fragment)
    }

    private func summonLibraryNote(target: String, docId: String = "") {
        let fragment = ClipperConfig.libraryNoteFragment(target: target, docId: docId)
        quickNoteController.hide(restoreFocus: false)
        workspaceWindowController.show(fragment: fragment)
    }

    private func openQuickChatWithSelection() {
        let (frontApp, sourceCtx) = SourceDetector.captureFrontmost()
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil

        // If Quick Chat itself is already frontmost, avoid self-copying; just show/focus cleanly
        if frontApp?.bundleIdentifier == Bundle.main.bundleIdentifier {
            quickChatController.show(nearDockFrame: dockFrame, returningFocusTo: nil, attachSelection: false)
            return
        }

        guard AXIsProcessTrusted() else {
            quickChatController.show(nearDockFrame: dockFrame, returningFocusTo: frontApp, attachSelection: false)
            toast.show("已打开随心聊（授权「辅助功能」后 ⌥S 将自动带入划词）", duration: 3.0)
            return
        }

        SelectionCapturer.captureCurrentSelection(sourceMeta: sourceCtx) { [weak self] payload in
            guard let self else { return }
            let rawHTML = payload?.html ?? ""
            let rawText = payload?.text ?? ""
            let hasContent = !(payload?.isEmpty ?? true)
            self.quickChatController.show(
                nearDockFrame: dockFrame,
                returningFocusTo: frontApp,
                selectionHTML: rawHTML,
                selectionText: rawText,
                sourceApp: sourceCtx.appName,
                sourceBundleId: sourceCtx.bundleId,
                windowTitle: sourceCtx.windowTitle,
                attachSelection: hasContent
            )
        }
    }

    private func summonAgentsWorkspace(sessionKey: String = "") {
        if shouldRouteToNativeWindow {
            let fragment = ClipperConfig.agentsWorkspaceFragment(sessionKey: sessionKey)
            workspaceWindowController.show(fragment: fragment)
            Task { [weak self] in await self?.client.notifyFocusAgentsTab(sessionKey: sessionKey) }
            return
        }
        let port = config.port
        Task { [weak self] in
            guard let self else { return }
            await self.client.notifyFocusAgentsTab(sessionKey: sessionKey)
            let focusedExisting = await Task.detached(priority: .userInitiated) {
                SourceDetector.focusExistingWorkspaceTab(port: port)
            }.value
            if focusedExisting { return }

            if let loginURL = self.config.discoverLoginURL() {
                let targetURL = self.config.webAgentsWorkspaceURL(loginURL: loginURL, sessionKey: sessionKey)
                _ = await MainActor.run { NSWorkspace.shared.open(targetURL) }
                return
            }
            self.toast.show("未检测到运行中的工作台（127.0.0.1:\(port)）", duration: 2.4)
        }
    }

    private func captureSelectionAndSend() {
        let (_, sourceCtx) = SourceDetector.captureFrontmost()
        guard AXIsProcessTrusted() else {
            handleMissingAccessibilityPermission()
            return
        }
        SelectionCapturer.captureCurrentSelection(sourceMeta: sourceCtx) { [weak self] payload in
            guard let self else { return }
            guard var captured = payload else {
                self.toast.show("未检测到划词选区（若已复制可点悬浮栏「剪贴板」）")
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

    private func handleDroppedDockContent(_ content: DockDropContent) {
        let (_, sourceCtx) = SourceDetector.captureFrontmost()
        switch content {
        case .files(let refs):
            deliverDroppedFiles(refs, sourceCtx: sourceCtx)
        case .missingFiles(let paths):
            let name = URL(fileURLWithPath: paths.first ?? "").lastPathComponent
            toast.show("未找到本地文件：\(name.isEmpty ? "路径无效" : name)", duration: 2.6)
        case .text(let html, let text, let url):
            let payload = CapturedClipPayload(
                html: html,
                text: text,
                appName: sourceCtx.appName.isEmpty ? "悬浮窗拖入" : sourceCtx.appName,
                bundleId: sourceCtx.bundleId,
                windowTitle: sourceCtx.windowTitle,
                url: url
            )
            guard !payload.isEmpty else { return }
            deliverClip(payload)
        case .empty:
            break
        }
    }

    private func enqueueClipOperation(_ operation: @escaping () async -> Void) {
        clipOperationLock.lock()
        let previous = lastClipOperationTask
        let next = Task { [weak self] in
            _ = self
            await previous?.value
            await operation()
        }
        lastClipOperationTask = next
        clipOperationLock.unlock()
    }

    private func makeClipToastCallbacks() -> ClipToastCallbacks {
        ClipToastCallbacks(
            onSelectBasket: { [weak self] fromBasketId, targetBasketId, itemIds, completion in
                guard let self else { return }
                self.enqueueClipOperation { [weak self] in
                    guard let self else { return }
                    do {
                        let moved = try await self.client.moveClipItems(
                            fromBasketId: fromBasketId,
                            toBasketId: targetBasketId,
                            itemIds: itemIds,
                            createNew: false,
                            activateTarget: true
                        )
                        await MainActor.run {
                            self.dockController.updateClipCount(moved.movedTo.count)
                            self.panelController.notifyClipUpdated()
                        }
                        completion(.success(ClipToastActionResult(
                            basketId: moved.movedTo.id,
                            basketTitle: moved.movedTo.title,
                            count: moved.movedTo.count,
                            baskets: moved.baskets,
                            createdNew: moved.movedTo.createdNew
                        )))
                    } catch {
                        completion(.failure(error))
                    }
                }
            },
            onCreateNewBasket: { [weak self] fromBasketId, title, itemIds, completion in
                guard let self else { return }
                self.enqueueClipOperation { [weak self] in
                    guard let self else { return }
                    do {
                        let moved = try await self.client.moveClipItems(
                            fromBasketId: fromBasketId,
                            toBasketId: nil,
                            itemIds: itemIds,
                            createNew: true,
                            newTitle: title,
                            activateTarget: true
                        )
                        await MainActor.run {
                            self.dockController.updateClipCount(moved.movedTo.count)
                            self.panelController.notifyClipUpdated()
                        }
                        completion(.success(ClipToastActionResult(
                            basketId: moved.movedTo.id,
                            basketTitle: moved.movedTo.title,
                            count: moved.movedTo.count,
                            baskets: moved.baskets,
                            createdNew: moved.movedTo.createdNew
                        )))
                    } catch {
                        completion(.failure(error))
                    }
                }
            },
            onOpenWorkbench: { [weak self] in
                self?.summonWorkbench()
            }
        )
    }

    private func deliverDroppedFiles(_ refs: [DroppedFileRef], sourceCtx: SourceContext) {
        guard !refs.isEmpty else { return }
        let appName = sourceCtx.appName.isEmpty ? "悬浮窗拖入" : sourceCtx.appName
        enqueueClipOperation { [weak self] in
            guard let self else { return }
            do {
                let res = try await self.client.addFiles(
                    refs,
                    appName: appName,
                    bundleId: sourceCtx.bundleId,
                    windowTitle: sourceCtx.windowTitle
                )
                let msg: String
                let toastHeader: String
                if res.addedCount == 1, let first = res.items.first {
                    let loc = first.lineRange.map { " (\($0))" } ?? ""
                    msg = "✓ 已收 #\(res.count) · \(first.fileName)\(loc)"
                    toastHeader = "✓ 已剪藏 · \(first.fileName)\(loc)"
                } else if res.addedCount > 1 {
                    let firstName = res.items.first?.fileName ?? refs.first?.displayName ?? "文档"
                    msg = "✓ 已收 \(res.addedCount) 份文档（共 #\(res.count)）· \(firstName) 等"
                    toastHeader = "✓ 已剪藏 \(res.addedCount) 份文档 · \(firstName) 等"
                } else {
                    msg = res.warnings.first ?? "未找到可收集的文档内容"
                    toastHeader = msg
                }
                let warnNote = (!res.warnings.isEmpty && res.addedCount > 0) ? res.warnings[0] : nil
                let itemIds = res.items.map(\.id).filter { !$0.isEmpty }
                let resolvedBaskets: [ClipBasketSummary]
                if let direct = res.baskets, !direct.isEmpty {
                    resolvedBaskets = direct
                } else if res.addedCount > 0 && !itemIds.isEmpty {
                    resolvedBaskets = (try? await self.client.fetchClipBaskets())?.baskets ?? []
                } else {
                    resolvedBaskets = []
                }
                let basketTitle = ClipBucketPicker.resolveBasketTitle(
                    basketId: res.basketId,
                    explicitTitle: nil,
                    baskets: resolvedBaskets
                )
                await MainActor.run {
                    self.dockController.updateClipCount(res.count)
                    self.panelController.notifyClipUpdated()
                    if res.addedCount > 0 && !itemIds.isEmpty {
                        let presentation = ClipToastPresentation(
                            headerTitle: toastHeader,
                            itemIds: itemIds,
                            currentBasketId: res.basketId,
                            currentBasketTitle: basketTitle,
                            currentBasketCount: res.count,
                            baskets: resolvedBaskets,
                            warningNote: warnNote
                        )
                        self.toast.showClipBucketPicker(presentation, callbacks: self.makeClipToastCallbacks())
                    } else {
                        let warnSuffix = warnNote.map { "（\($0)）" } ?? ""
                        self.toast.show(msg + warnSuffix, duration: 2.8)
                    }
                }
            } catch DshClientError.disabled {
                await MainActor.run {
                    self.toast.show("随手剪藏当前处于关闭状态，请在工作台开启", duration: 2.4)
                }
            } catch DshClientError.apiError(let apiMsg) {
                if apiMsg.contains("未知剪藏操作") {
                    if let fallbackCount = await self.fallbackDeliverTextFiles(refs, appName: appName, sourceCtx: sourceCtx) {
                        await MainActor.run {
                            self.dockController.updateClipCount(fallbackCount.totalCount)
                            self.panelController.notifyClipUpdated()
                            self.toast.show(fallbackCount.message, duration: 2.8)
                        }
                        return
                    }
                    await MainActor.run {
                        self.toast.show("当前工作台为旧进程，请重启工作台以启用文档解析", duration: 3.0)
                    }
                    return
                }
                await MainActor.run {
                    self.dockController.triggerPetReaction(.failed)
                    self.toast.show("文档剪藏失败：\(apiMsg)", duration: 2.8)
                }
            } catch {
                let queued = CapturedClipPayload(
                    text: refs.map(\.shortLabel).joined(separator: "\n"),
                    appName: appName,
                    bundleId: sourceCtx.bundleId,
                    windowTitle: sourceCtx.windowTitle,
                    fileRefs: refs
                )
                try? self.client.enqueueOffline(queued)
                await MainActor.run {
                    self.toast.show("工作台未响应，文档引用已暂存到本地队列", duration: 2.6)
                }
            }
        }
    }

    private func fallbackDeliverTextFiles(
        _ refs: [DroppedFileRef],
        appName: String,
        sourceCtx: SourceContext
    ) async -> (totalCount: Int, message: String)? {
        var added = 0
        var lastCount = 0
        var firstLabel = ""
        for ref in refs {
            guard let data = try? Data(contentsOf: URL(fileURLWithPath: ref.path)),
                  data.count <= 2 * 1024 * 1024,
                  !data.prefix(2048).contains(0),
                  let raw = String(data: data, encoding: .utf8) else {
                continue
            }
            let normalized = raw.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            let sliceText: String
            if let start = ref.lineStart, start > 0 {
                let lines = normalized.components(separatedBy: "\n")
                let clampedStart = max(1, min(start, lines.count))
                let clampedEnd = max(clampedStart, min(ref.lineEnd ?? clampedStart, lines.count))
                sliceText = lines[(clampedStart - 1)...(clampedEnd - 1)].joined(separator: "\n")
            } else {
                sliceText = String(normalized.prefix(60_000))
            }
            let header = "> 文件：`\(ref.path)\(ref.lineRangeLabel.map { ":\($0)" } ?? "")`\n\n"
            let ext = URL(fileURLWithPath: ref.path).pathExtension.lowercased()
            let body: String
            if ["md", "markdown", "txt"].contains(ext) {
                body = header + sliceText
            } else {
                body = header + "```\(ext)\n\(sliceText)\n```"
            }
            let payload = CapturedClipPayload(
                text: body,
                appName: appName,
                bundleId: sourceCtx.bundleId,
                windowTitle: ref.shortLabel,
                url: URL(fileURLWithPath: ref.path).absoluteString
            )
            if let res = try? await self.client.addClip(payload) {
                added += 1
                lastCount = res.count
                if firstLabel.isEmpty { firstLabel = ref.shortLabel }
            }
        }
        guard added > 0 else { return nil }
        let msg = added == 1
            ? "✓ 已收 #\(lastCount) · \(firstLabel)"
            : "✓ 已收 \(added) 份文本文档（共 #\(lastCount)）"
        return (lastCount, msg)
    }

    private func deliverClip(_ payload: CapturedClipPayload) {
        enqueueClipOperation { [weak self] in
            guard let self else { return }
            do {
                let res = try await self.client.addClip(payload)
                let featureText = Self.formatFeatures(res.features)
                let suffix = featureText.isEmpty ? "" : " · \(featureText)"
                let plainHeaderText = "✓ 已收 #\(res.count) · \(res.label)\(suffix)"
                let interactiveHeaderText = "✓ 已剪藏 · \(res.label)\(suffix)"
                let itemIds = res.item.map { [$0.id] } ?? []
                let resolvedBaskets: [ClipBasketSummary]
                if let direct = res.baskets, !direct.isEmpty {
                    resolvedBaskets = direct
                } else if !itemIds.isEmpty {
                    resolvedBaskets = (try? await self.client.fetchClipBaskets())?.baskets ?? []
                } else {
                    resolvedBaskets = []
                }
                let basketTitle = ClipBucketPicker.resolveBasketTitle(
                    basketId: res.basketId,
                    explicitTitle: res.basketTitle,
                    baskets: resolvedBaskets
                )
                await MainActor.run {
                    self.dockController.updateClipCount(res.count)
                    self.panelController.notifyClipUpdated()
                    if !itemIds.isEmpty {
                        let presentation = ClipToastPresentation(
                            headerTitle: interactiveHeaderText,
                            itemIds: itemIds,
                            currentBasketId: res.basketId,
                            currentBasketTitle: basketTitle,
                            currentBasketCount: res.count,
                            baskets: resolvedBaskets
                        )
                        self.toast.showClipBucketPicker(presentation, callbacks: self.makeClipToastCallbacks())
                    } else {
                        self.toast.show(plainHeaderText)
                    }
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
            }
        }
    }

    private func summonMeetingTab() {
        if shouldRouteToNativeWindow {
            workspaceWindowController.show(fragment: ClipperConfig.meetingSectionFragment)
            Task { [weak self] in await self?.client.notifyFocusMeetingTab() }
            return
        }
        let port = config.port
        Task { [weak self] in
            guard let self else { return }
            await self.client.notifyFocusMeetingTab()
            let focusedExisting = await Task.detached(priority: .userInitiated) {
                SourceDetector.focusExistingWorkspaceTab(port: port)
            }.value
            if focusedExisting { return }

            if let loginURL = self.config.discoverLoginURL() {
                let targetURL = self.config.webMeetingSectionURL(loginURL: loginURL)
                _ = await MainActor.run { NSWorkspace.shared.open(targetURL) }
                return
            }
            self.toast.show("未检测到运行中的工作台（127.0.0.1:\(port)）", duration: 2.4)
        }
    }

    private func summonWorkbench() {
        if config.openMode == "panel" {
            let (frontApp, _) = SourceDetector.captureFrontmost()
            panelController.toggle(returningFocusTo: frontApp)
            return
        }

        if shouldRouteToNativeWindow {
            workspaceWindowController.show(fragment: ClipperConfig.clipSectionFragment)
            Task { [weak self] in
                guard let self else { return }
                await self.client.notifyFocusClipTab()
                _ = await self.client.flushOfflineQueue()
            }
            return
        }

        let port = config.port
        Task { [weak self] in
            guard let self else { return }
            await self.client.notifyFocusClipTab()
            _ = await self.client.flushOfflineQueue()

            let focusedExisting = await Task.detached(priority: .userInitiated) {
                SourceDetector.focusExistingWorkspaceTab(port: port)
            }.value

            if focusedExisting { return }

            if let loginURL = self.config.discoverLoginURL() {
                let targetURL = self.config.webClipSectionURL(loginURL: loginURL)
                _ = await MainActor.run { NSWorkspace.shared.open(targetURL) }
                return
            }

            if !self.config.followDshLifecycle && self.config.autoStartWorkspace {
                if (try? await self.client.ensureWorkspaceRunning()) != nil,
                   let loginURL = self.config.discoverLoginURL() {
                    let targetURL = self.config.webClipSectionURL(loginURL: loginURL)
                    _ = await MainActor.run { NSWorkspace.shared.open(targetURL) }
                    return
                }
            }

            self.toast.show("未检测到运行中的工作台（127.0.0.1:\(port)）", duration: 2.4)
        }
    }

    private static func formatFeatures(_ features: [String]) -> String {
        let map: [String: String] = ["table": "含表格", "code": "含代码", "math": "含公式"]
        return features.compactMap { map[$0] }.prefix(2).joined(separator: "/")
    }

    private func promptAccessibilityIfNeeded() {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
    }

    private func openAccessibilityPrivacySettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }

    private func handleMissingAccessibilityPermission() {
        hotKeyManager.ensurePermissionMonitoring()
        if !hasPromptedAccessibilityThisSession {
            hasPromptedAccessibilityThisSession = true
            toast.show("请在「系统设置 → 辅助功能」勾选 Siling（勾选后自动生效；临时可先 ⌘C 再点「剪贴板」）", duration: 3.8)
            promptAccessibilityIfNeeded()
            return
        }
        showAccessibilityRepairAlert()
    }

    private func showAccessibilityRepairAlert() {
        guard !isAccessibilityAlertShowing else { return }
        isAccessibilityAlertShowing = true
        defer { isAccessibilityAlertShowing = false }

        let response: NSApplication.ModalResponse = NSApp.withModalActivationKeepingBackgroundWindowsDown(
            shouldRestoreFocus: { (resp: NSApplication.ModalResponse) in
                resp != .alertFirstButtonReturn && resp != .alertSecondButtonReturn
            }
        ) {
            let alert = NSAlert()
            alert.alertStyle = .informational
            alert.messageText = "Siling 的辅助功能权限仍未生效"
            alert.informativeText = """
            当前运行路径：\(Bundle.main.bundlePath)

            如果「系统设置 → 隐私与安全性 → 辅助功能」中已看到 Siling 处于开启状态但依然弹窗，通常是旧版本或其他工作树的临时签名缓存冲突所致（直接拨动开关不会刷新签名）。

            点击「重置旧权限并打开设置」将自动清除失效记录并打开设置，随后重新开启一次 Siling 即可生效；也可直接先 ⌘C 再按 ⌥V 或点击悬浮栏「剪贴板」（免权限）。
            """
            alert.addButton(withTitle: "重置旧权限并打开设置")
            alert.addButton(withTitle: "在访达中显示应用并打开设置")
            alert.addButton(withTitle: "暂不授权（用剪贴板）")
            return alert.runModal()
        }
        switch response {
        case .alertFirstButtonReturn:
            performResetAndReauthorizeAccessibility()
        case .alertSecondButtonReturn:
            NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
            openAccessibilityPrivacySettings()
        default:
            break
        }
    }

    private func performResetAndReauthorizeAccessibility() {
        let bundleId = Bundle.main.bundleIdentifier ?? "com.siling.app"
        hotKeyManager.ensurePermissionMonitoring()
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/tccutil")
            proc.arguments = ["reset", "Accessibility", bundleId]
            let pipe = Pipe()
            proc.standardOutput = pipe
            proc.standardError = pipe
            var exitCode: Int32 = -1
            do {
                try proc.run()
                proc.waitUntilExit()
                exitCode = proc.terminationStatus
            } catch {
                self?.logDiagnostic("tccutil reset failed: \(error.localizedDescription)")
            }
            let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            self?.logDiagnostic("tccutil reset Accessibility \(bundleId) status=\(exitCode) output=\(out)")

            DispatchQueue.main.async {
                guard let self else { return }
                self.hasPromptedAccessibilityThisSession = true
                self.promptAccessibilityIfNeeded()
                self.openAccessibilityPrivacySettings()
                self.toast.show("已清除旧权限缓存，请在打开的「辅助功能」中重新开启 Siling", duration: 4.0)
            }
        }
    }

    // MARK: - Menu Actions

    @objc private func toggleFloatingDockAction() {
        if dockController.isVisible {
            dockController.hide()
            config.showFloatingDock = false
        } else {
            dockController.show()
            config.showFloatingDock = true
        }
        persistConfig()
    }

    @objc private func togglePetEnabledFromMenu() {
        config.petEnabled.toggle()
        dockController.updatePetPreference(currentPetPreferenceFromConfig(), catalog: discoverPetCatalog())
        persistConfig()
        toast.show(config.petEnabled ? "✓ 已开启桌面宠物" : "已切换为极简悬浮胶囊")
    }

    @objc private func togglePetFollowCursorFromMenu() {
        config.petFollowCursor.toggle()
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
    }

    @objc private func togglePetRoamFromMenu() {
        config.petRoamEnabled.toggle()
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
    }

    @objc private func togglePetEdgeSnapFromMenu() {
        config.petEdgeSnapEnabled.toggle()
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
    }

    @objc private func togglePetIdleActionsFromMenu() {
        config.petIdleActionsEnabled.toggle()
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
    }

    @objc private func togglePetRestReminderFromMenu() {
        config.petRestReminderEnabled.toggle()
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
        settingsWindowController?.syncFromConfig()
        toast.show(
            config.petRestReminderEnabled
                ? "✓ 已开启休息提醒（每 \(config.petRestReminderIntervalMinutes) 分钟）"
                : "已关闭定时休息提醒"
        )
    }

    @objc private func selectPetRestIntervalFromMenu(_ sender: NSMenuItem) {
        guard let mins = sender.representedObject as? Int else { return }
        config.petRestReminderEnabled = true
        config.petRestReminderIntervalMinutes = ClipperConfig.clampRestReminderIntervalMinutes(mins)
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
        settingsWindowController?.syncFromConfig()
        toast.show("✓ 已设为每 \(config.petRestReminderIntervalMinutes) 分钟提醒休息")
    }

    @objc private func previewPetRestReminderFromMenu() {
        if !dockController.isVisible {
            dockController.show()
        }
        dockController.triggerRestReminder(isScheduled: false)
    }

    @objc private func previewPetRestAggressiveFromMenu() {
        if !dockController.isVisible {
            dockController.show()
        }
        dockController.triggerRestReminder(isScheduled: false, modeOverride: .aggressive)
    }

    @objc private func selectPetRestModeFromMenu(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        config.petRestReminderMode = ClipperConfig.normalizeRestReminderMode(raw)
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
        settingsWindowController?.syncFromConfig()
        let parsed = PetRestReminderMode.parse(config.petRestReminderMode)
        toast.show("✓ 已切换休息提醒模式：\(parsed.label)")
    }

    @objc private func selectPetRestBreakDurationFromMenu(_ sender: NSMenuItem) {
        guard let mins = sender.representedObject as? Int else { return }
        config.petRestBreakDurationMinutes = ClipperConfig.clampRestBreakDurationMinutes(mins)
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
        settingsWindowController?.syncFromConfig()
        toast.show("✓ 已设居中休息倒计时为 \(config.petRestBreakDurationMinutes) 分钟")
    }

    @objc private func selectPetRestAggressiveActionFromMenu(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        config.petRestAggressiveAction = ClipperConfig.normalizeRestAggressiveAction(raw)
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
        settingsWindowController?.syncFromConfig()
        toast.show("✓ 已更新居中提醒动作：\(sender.title)")
    }

    @objc private func previewPetRestTsundereFromMenu() {
        if !dockController.isVisible {
            dockController.show()
        }
        dockController.triggerRestReminder(isScheduled: false, styleOverride: .tsundere)
    }

    @objc private func previewPetRestGentleFromMenu() {
        if !dockController.isVisible {
            dockController.show()
        }
        dockController.triggerRestReminder(isScheduled: false, styleOverride: .gentle)
    }

    @objc private func openPetRestDrawerFromMenu() {
        dockController.openRestTimerDrawer()
    }

    @objc private func selectPetRestStyleFromMenu(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        config.petRestReminderStyle = ClipperConfig.normalizeRestReminderStyle(raw)
        dockController.updatePetPreference(currentPetPreferenceFromConfig())
        persistConfig()
        settingsWindowController?.syncFromConfig()
        toast.show("✓ 已切换休息提醒风格：\(PetRestReminderStyle.parse(config.petRestReminderStyle).label)")
    }

    @objc private func resetPetRestReminderFromMenu() {
        dockController.resetRestReminderTimer()
        toast.show("✓ 已重新开始休息提醒计时（\(config.petRestReminderIntervalMinutes) 分钟）")
    }

    @objc private func triggerPetExtraActionFromMenu(_ sender: NSMenuItem) {
        guard let actionId = sender.representedObject as? String, !actionId.isEmpty else { return }
        if !dockController.isVisible {
            dockController.show()
        }
        _ = dockController.triggerExtraAction(id: actionId)
    }

    @objc private func dockPetLeftFromMenu() {
        if !dockController.isVisible { dockController.show() }
        dockController.setDockedEdge(.left)
    }

    @objc private func dockPetRightFromMenu() {
        if !dockController.isVisible { dockController.show() }
        dockController.setDockedEdge(.right)
    }

    @objc private func undockPetFromMenu() {
        dockController.setDockedEdge(.none)
    }

    @objc private func triggerPetWaveFromMenu() {
        dockController.triggerPetReaction(.waving, cycles: 2)
    }

    @objc private func triggerPetJumpFromMenu() {
        dockController.triggerPetReaction(.jumping, cycles: 2)
    }

    @objc private func openCustomPetsFolderFromMenu() {
        openCustomPetsFolder()
    }

    @objc private func toggleRecordMenuAction() {
        if recorder.snapshot().state == .idle {
            startRecordingFromDock(mode: .dual)
        } else {
            stopRecordingFromDock()
        }
    }

    @objc private func openMeetingTabMenuAction() { summonMeetingTab() }
    @objc private func openMailMenuAction() { summonMailWorkspace(threadId: latestUnreadMail?.threadId ?? "") }
    @objc private func openQuickChatMenuAction() { openQuickChatFromDock() }
    @objc private func openQuickNoteMenuAction() { openQuickNoteFromTrigger() }
    @objc private func openLauncherMenuAction() { openQuickLauncher(tab: .all, source: .menu) }
    @objc private func openClipboardHistoryMenuAction() { openQuickLauncher(tab: .clipboard, source: .menu) }
    @objc private func captureScreenshotMenuAction() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
            self?.startScreenshotCapture()
        }
    }
    @objc private func pinClipboardMenuAction() { pinClipboardImageAction() }
    @objc private func openShortcutsSettingsAction() {
        workspaceWindowController.openUnifiedSettings(tab: "shortcuts")
    }

    @objc private func summonWorkbenchAction() { summonWorkbench() }
    @objc private func clipSelectionAction() { captureSelectionAndSend() }
    @objc private func clipClipboardAction() { captureClipboardNow() }

    @objc private func openPreferencesAction() {
        workspaceWindowController.openUnifiedSettings(tab: "general")
    }

    @objc private func restartBackendMenuAction() {
        restartBackendServices(completion: nil)
    }

    private func openLauncherLogAction() {
        let logURL = LocalStackManager.launcherLogURL
        if FileManager.default.fileExists(atPath: logURL.path) {
            NSWorkspace.shared.open(logURL)
        } else {
            let dir = logURL.deletingLastPathComponent()
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            NSWorkspace.shared.open(dir)
        }
    }

    private func restartBackendServices(completion: (() -> Void)?) {
        if recorder.snapshot().state != .idle {
            toast.show("当前正在会议录音中，请先停止录音后再重启后台服务", duration: 3.0)
            completion?()
            return
        }
        let cfg = config!
        toast.show("正在重启本地 API 与工作台后端…", duration: 2.8)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            LocalStackManager.stopBackendServices(config: cfg, stopApi: true)
            let result = LocalStackManager.runBackendLauncher(config: cfg, restartDsh: false)
            DispatchQueue.main.async {
                guard let self else {
                    completion?()
                    return
                }
                self.client.clearCookies()
                self.boundDshPid = self.config.discoverDshPid()
                self.missedHealthChecks = 0
                if result.exitCode == 0 {
                    self.everObservedWorkspaceAlive = true
                    if self.workspaceWindowController.isVisible {
                        self.workspaceWindowController.reload(forceReauth: true)
                    }
                    self.panelController.reload()
                    self.quickChatController.reload()
                    self.quickNoteController.reload()
                    Task { [weak self] in
                        await self?.refreshMailBadgeFromServer()
                        await self?.refreshAgentActivityFromServer()
                    }
                    self.toast.show("✓ 本地后端服务已重启并重新连接", duration: 2.6)
                } else {
                    self.toast.show("后台重启失败（退出码 \(result.exitCode)），可在偏好设置查看日志", duration: 3.6)
                }
                self.settingsWindowController?.refreshServiceStatus()
                completion?()
            }
        }
    }

    private func stopBackendServicesManually(completion: (() -> Void)?) {
        if recorder.snapshot().state != .idle {
            toast.show("当前正在会议录音中，请先停止录音后再停止后台服务", duration: 3.0)
            completion?()
            return
        }
        let cfg = config!
        toast.show("正在停止本地 API 与工作台后端…", duration: 2.2)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            LocalStackManager.stopBackendServices(config: cfg, stopApi: true)
            DispatchQueue.main.async {
                guard let self else {
                    completion?()
                    return
                }
                self.client.clearCookies()
                self.boundDshPid = nil
                self.toast.show("✓ 已停止本地 API 与工作台后端", duration: 2.4)
                self.settingsWindowController?.refreshServiceStatus()
                completion?()
            }
        }
    }

    @objc private func openWorkspaceWindowAction() {
        workspaceWindowController.show()
    }

    @objc private func hibernateWorkspaceAction() {
        workspaceWindowController.hibernateAndHide()
    }

    @objc private func openCurrentInBrowserAction() {
        workspaceWindowController.openCurrentInDefaultBrowser()
    }

    @objc private func switchToAgentsMenuAction() {
        workspaceWindowController.switchWorkspace(fragment: "#workspace=agents")
    }

    @objc private func switchToLibraryMenuAction() {
        workspaceWindowController.switchWorkspace(fragment: "#workspace=library")
    }

    @objc private func switchToPersonalMenuAction() {
        workspaceWindowController.switchWorkspace(fragment: "#workspace=personal")
    }

    @objc private func switchToMailMenuAction() {
        workspaceWindowController.switchWorkspace(fragment: "#workspace=mail")
    }

    @objc private func reloadWorkspaceAction() {
        workspaceWindowController.reload(forceReauth: false)
    }

    @objc private func forceReloadWorkspaceAction() {
        workspaceWindowController.reload(forceReauth: true)
    }

    @objc private func zoomInWorkspaceAction() {
        workspaceWindowController.zoomIn()
    }

    @objc private func zoomOutWorkspaceAction() {
        workspaceWindowController.zoomOut()
    }

    @objc private func resetZoomWorkspaceAction() {
        workspaceWindowController.resetZoom()
    }

    @objc private func selectNativeMode() {
        config.openMode = "native"
        syncActivationPolicy()
        persistConfig()
        workspaceWindowController.show()
        toast.show("已切换：原生 Mac 窗口模式（WebKit）")
    }

    @objc private func selectWebMode() {
        config.openMode = "web"
        syncActivationPolicy()
        persistConfig()
        toast.show("已切换：唤出默认浏览器 Web 工作台")
    }

    @objc private func selectPanelMode() {
        config.openMode = "panel"
        syncActivationPolicy()
        persistConfig()
        toast.show("已切换：唤出独立悬浮窗")
    }

    @objc private func openFloatingPanelAction() {
        let (frontApp, _) = SourceDetector.captureFrontmost()
        panelController.show(returningFocusTo: frontApp)
    }

    private func reconfigureHotKeys() {
        hotKeyManager.configure(
            clipHotkeysEnabled: config.hotkeysEnabled,
            launcherHotkeysEnabled: config.launcherEnabled,
            screenshotHotkeysEnabled: config.screenshotHotkeysEnabled,
            customBindings: config.hotkeyBindings
        )
    }

    @objc private func toggleHotkeys() {
        config.hotkeysEnabled.toggle()
        reconfigureHotKeys()
        if config.hotkeysEnabled {
            toast.show("已启用剪藏全局快捷键")
        } else {
            toast.show("已暂停剪藏全局快捷键（仍可通过悬浮栏按钮操作）")
        }
        persistConfig()
    }

    @objc private func toggleLauncherEnabled() {
        config.launcherEnabled.toggle()
        reconfigureHotKeys()
        toast.show(config.launcherEnabled ? "已启用快捷启动器全局热键" : "已暂停快捷启动器全局热键（仍可从悬浮栏与菜单打开）")
        persistConfig()
    }

    @objc private func toggleScreenshotHotkeysEnabled() {
        config.screenshotHotkeysEnabled.toggle()
        reconfigureHotKeys()
        toast.show(config.screenshotHotkeysEnabled ? "已启用截屏与贴图全局热键" : "已暂停截屏与贴图全局热键")
        persistConfig()
    }

    @objc private func toggleClipboardHistoryEnabled() {
        config.clipboardHistoryEnabled.toggle()
        if config.clipboardHistoryEnabled {
            clipboardMonitor.start()
            toast.show("已开启后台剪贴板历史记录")
        } else {
            clipboardMonitor.stop()
            toast.show("已暂停后台剪贴板历史记录")
        }
        persistConfig()
    }

    @objc private func toggleMailNotifications() {
        config.mailNotificationsEnabled.toggle()
        if !config.mailNotificationsEnabled {
            dockController.dismissMailAlert()
            toast.show("已暂停桌面悬浮栏新邮件弹窗提醒（仍保留未读角标）")
        } else {
            toast.show("已开启桌面悬浮栏新邮件提醒")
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
        if workspaceWindowController.isVisible {
            workspaceWindowController.reload(forceReauth: true)
        }
        panelController.reload()
        quickChatController.reload()
        quickNoteController.reload()
        Task { [weak self] in await self?.refreshMailBadgeFromServer() }
        toast.show("已切换至主工作台端口 3081")
    }

    @objc private func selectPort3082() {
        config.port = 3082
        boundDshPid = config.discoverDshPid()
        missedHealthChecks = 0
        persistConfig()
        if workspaceWindowController.isVisible {
            workspaceWindowController.reload(forceReauth: true)
        }
        panelController.reload()
        quickChatController.reload()
        quickNoteController.reload()
        Task { [weak self] in await self?.refreshMailBadgeFromServer() }
        toast.show("已切换至工作树端口 3082")
    }

    @objc private func requestAccessibilityPermission() {
        if AXIsProcessTrusted() {
            refreshMenuStates()
            toast.show("辅助功能权限已授权 ✓（\(hotKeyManager.statusDescription)）")
        } else {
            hotKeyManager.ensurePermissionMonitoring()
            hasPromptedAccessibilityThisSession = true
            promptAccessibilityIfNeeded()
            openAccessibilityPrivacySettings()
        }
    }

    @objc private func resetAndRequestAccessibilityPermission() {
        performResetAndReauthorizeAccessibility()
    }

    @objc private func revealAppInFinderAction() {
        NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
    }

    @objc private func openAudioPrivacySettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func quitAction() {
        NSApp.terminate(nil)
    }
}

extension NSPanel {
    /// Routes standard editing shortcuts (⌘A/C/V/X/Z/⇧⌘Z) down the key panel's responder chain
    /// so non-activating utility panels keep editing & clipboard shortcuts working while Siling stays inactive.
    func handleStandardEditKeyEquivalent(_ event: NSEvent) -> Bool {
        guard !NSApp.isActive else { return false }
        if let inputClient = firstResponder as? NSTextInputClient, inputClient.hasMarkedText() {
            return false
        }
        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let chars = (event.charactersIgnoringModifiers ?? "").lowercased()
        let action: Selector?
        if mods == .command {
            switch chars {
            case "a": action = #selector(NSResponder.selectAll(_:))
            case "c": action = #selector(NSText.copy(_:))
            case "v": action = #selector(NSText.paste(_:))
            case "x": action = #selector(NSText.cut(_:))
            case "z": action = Selector(("undo:"))
            default: action = nil
            }
        } else if mods == [.command, .shift], chars == "z" {
            action = Selector(("redo:"))
        } else {
            action = nil
        }
        guard let action else { return false }
        if let responder = firstResponder, responder.tryToPerform(action, with: nil) {
            return true
        }
        return NSApp.sendAction(action, to: nil, from: self)
    }
}

extension NSApplication {
    /// Activates temporarily for a system modal dialog (`NSSavePanel` / `NSAlert`) triggered from a utility feature
    /// while pushing any visible on-Space normal windows (e.g. the main workspace window) back down and restoring
    /// focus to the previously frontmost external app on dismissal.
    func withModalActivationKeepingBackgroundWindowsDown<T>(
        shouldRestoreFocus: (T) -> Bool = { _ in true },
        _ body: () -> T
    ) -> T {
        let wasActive = isActive
        let previousApp: NSRunningApplication?
        let backgroundNormalWindows: [NSWindow]
        if !wasActive {
            let front = NSWorkspace.shared.frontmostApplication
            previousApp = (front?.bundleIdentifier != Bundle.main.bundleIdentifier) ? front : nil
            backgroundNormalWindows = windows.filter { win in
                win.isVisible && !win.isMiniaturized && win.level == .normal && !(win is NSPanel) && win.isOnActiveSpace
            }
        } else {
            previousApp = nil
            backgroundNormalWindows = []
        }

        var modalActive = true
        let pushBack = {
            guard modalActive else { return }
            for win in backgroundNormalWindows where win.isVisible && !win.isMiniaturized {
                win.orderBack(nil)
            }
        }

        if !wasActive {
            activate(ignoringOtherApps: true)
            pushBack()
            CFRunLoopPerformBlock(CFRunLoopGetMain(), CFRunLoopMode.commonModes.rawValue) {
                pushBack()
            }
            CFRunLoopWakeUp(CFRunLoopGetMain())
        }

        let result = body()
        modalActive = false

        if !wasActive, shouldRestoreFocus(result), let prev = previousApp, !prev.isTerminated {
            for win in backgroundNormalWindows where win.isVisible && !win.isMiniaturized {
                win.orderBack(nil)
            }
            if #available(macOS 14.0, *) {
                yieldActivation(to: prev)
            }
            prev.activate()
        }
        return result
    }
}

extension AppDelegate: NSMenuDelegate {
    func menuWillOpen(_ menu: NSMenu) {
        refreshMenuStates()
    }
}
