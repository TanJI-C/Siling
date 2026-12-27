import AppKit
import ApplicationServices
import SilingCore

final class AppDelegate: NSObject, NSApplicationDelegate {
    var config: ClipperConfig!
    var boundDshPid: pid_t?
    var client: DshClient!
    var workspaceWindowController: WorkspaceWindowController!
    var settingsWindowController: AppSettingsWindowController!
    var panelController: FloatingClipController!
    var quickChatController: QuickChatPanelController!
    var quickNoteController: QuickNotePanelController!
    var frecencyStore: FrecencyStore!
    var appSearchIndex: AppSearchIndex!
    var fileSearchEngine: FileSearchEngine!
    var clipboardStore: ClipboardHistoryStore!
    var clipboardMonitor: ClipboardHistoryMonitor!
    var quickLauncherController: QuickLauncherPanelController!
    var pinnedImageManager: PinnedImageManager!
    var screenshotController: ScreenshotCaptureController!
    var hotKeyManager: HotKeyManager!
    let recorder = MeetingRecorder()
    let loginItemManager = LoginItemManager()
    var bridgeServer: RecorderBridgeServer?
    var dockController: FloatingDockController!
    let toast = ToastHUD()
    var statusItem: NSStatusItem!
    let diagnosticLogQueue = DispatchQueue(label: "com.siling.app.diagnostic-log", qos: .utility)

    var launchedAsFollower = false
    var skipStopBackendOnQuit = false
    var isStoppingBackendForQuit = false

    var watchdogTimer: Timer?
    var dockRefreshTimer: Timer?
    var mailBadgeTimer: Timer?
    var missedHealthChecks = 0
    var everObservedWorkspaceAlive = false
    let launchDate = Date()
    var activeNativeMeetingId: String = ""
    var warnedSystemSilent = false
    var mailUnreadCount: Int = 0
    var latestUnreadMail: MailBadgeMessage?
    var isMarkingMailRead = false
    var lastKnownAccessibilityTrusted = false
    var hasPromptedAccessibilityThisSession = false
    var isAccessibilityAlertShowing = false
    let clipOperationLock = NSLock()
    var lastClipOperationTask: Task<Void, Never>?

    var statusInfoItem: NSMenuItem!
    var workspaceWindowMenuItem: NSMenuItem!
    var dockToggleItem: NSMenuItem!
    var petEnabledMenuItem: NSMenuItem!
    var petFollowCursorMenuItem: NSMenuItem!
    var petRoamMenuItem: NSMenuItem!
    var petEdgeSnapMenuItem: NSMenuItem!
    var petIdleActionsMenuItem: NSMenuItem!
    var petRestReminderRootMenuItem: NSMenuItem!
    var petRestReminderMenuItem: NSMenuItem!
    var petRestIntervalMenuItems: [Int: NSMenuItem] = [:]
    var petRestStyleMenuItems: [String: NSMenuItem] = [:]
    var petRestModeMenuItems: [String: NSMenuItem] = [:]
    var petRestBreakDurationMenuItems: [Int: NSMenuItem] = [:]
    var petRestActionMenuItems: [String: NSMenuItem] = [:]
    var recordMenuItem: NSMenuItem!
    var mailMenuItem: NSMenuItem!
    var mailNotifyMenuItem: NSMenuItem!
    var openNativeModeItem: NSMenuItem!
    var openWebModeItem: NSMenuItem!
    var openPanelModeItem: NSMenuItem!
    var hotkeysMenuItem: NSMenuItem!
    var launcherEnabledMenuItem: NSMenuItem!
    var screenshotHotkeysMenuItem: NSMenuItem!
    var quickChatMenuItem: NSMenuItem!
    var quickNoteMenuItem: NSMenuItem!
    var launcherActionMenuItem: NSMenuItem!
    var clipHistActionMenuItem: NSMenuItem!
    var screenshotActionMenuItem: NSMenuItem!
    var pinClipboardActionMenuItem: NSMenuItem!
    var summonClipMenuItem: NSMenuItem!
    var clipSelMenuItem: NSMenuItem!
    var clipBoardMenuItem: NSMenuItem!
    var clipboardHistoryMenuItem: NSMenuItem!
    var followDshMenuItem: NSMenuItem!
    var onTopMenuItem: NSMenuItem!
    var permissionMenuItem: NSMenuItem!
    var resetPermissionMenuItem: NSMenuItem!
    var port3081Item: NSMenuItem!
    var port3082Item: NSMenuItem!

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

    func refreshDockIconFromBundle() {
        guard let iconURL = Bundle.main.url(forResource: "AppIcon", withExtension: "icns"),
              let iconImage = NSImage(contentsOf: iconURL) else {
            return
        }
        NSApp.applicationIconImage = iconImage
        NSApp.dockTile.display()
    }

    func syncActivationPolicy() {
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

    var shouldRouteToNativeWindow: Bool {
        config.isNativeWindowMode || workspaceWindowController.isVisible
    }

    func terminateDuplicateInstances() {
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

    // MARK: - Lifecycle Binding (Follow DeepSeek Harness)

    func startLifecycleWatchdog() {
        watchdogTimer?.invalidate()
        watchdogTimer = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) { [weak self] _ in
            self?.checkWorkspaceLifecycle()
        }
    }

    func checkWorkspaceLifecycle() {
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
}
