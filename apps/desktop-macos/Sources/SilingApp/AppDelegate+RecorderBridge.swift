import AppKit
import ApplicationServices
import SilingCore

extension AppDelegate {
    // MARK: - Loopback Recorder Bridge (Web <-> Native Sync)

    func startRecorderBridge() {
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

    static func snapshotDict(_ s: RecordingSnapshot) -> [String: Any] {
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

    func runOnMain<T>(_ work: () throws -> T) rethrows -> T {
        if Thread.isMainThread {
            return try work()
        }
        return try DispatchQueue.main.sync(execute: work)
    }

    func assistantStatusDictOnMain() -> [String: Any] {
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

    func discoverPetCatalog() -> [PetPackage] {
        PetCatalog.discoverPets(
            searchRoots: PetCatalog.defaultSearchRoots(
                bundleResourceURL: Bundle.main.resourceURL,
                workspaceCheckout: config.workspaceCheckout
            )
        )
    }

    func currentPetPreferenceFromConfig() -> FloatingDockController.PetPreference {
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

    func applyPetPreferenceFromDock(_ pref: FloatingDockController.PetPreference) {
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

    func availableRestActionOptions() -> [(id: String, label: String)] {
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

    func openCustomPetsFolder() {
        let dir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".siling-pets", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        NSWorkspace.shared.open(dir)
    }

    func handleAgentStatusOnMain(_ payload: [String: Any]) -> [String: Any] {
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

    func refreshAgentActivityFromServer() async {
        guard let activity = try? await client.fetchAgentActivitySummary() else { return }
        await MainActor.run {
            self.dockController.updateAgentActivity(activity)
        }
    }

    func applyAssistantConfigOnMain(_ patch: [String: Any]) -> [String: Any] {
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

    func performAssistantActionOnMain(_ action: String, payload: [String: Any]) throws -> [String: Any] {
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

    func makeMailNotice(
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

    func handleMailNotifyOnMain(_ payload: [String: Any]) -> [String: Any] {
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

    func startMailBadgeSyncTimer() {
        mailBadgeTimer?.invalidate()
        mailBadgeTimer = Timer.scheduledTimer(withTimeInterval: 60.0, repeats: true) { [weak self] _ in
            guard let self else { return }
            Task { [weak self] in
                await self?.refreshMailBadgeFromServer()
            }
        }
    }

    func refreshMailBadgeFromServer() async {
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

    func showLatestUnreadPreviewFromDock() {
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

    func markMailReadFromDock(_ notice: FloatingDockController.MailNotice) {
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

    func summonMailWorkspace(threadId: String = "") {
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

    func startRecordingFromDock(mode: RecordingMode) {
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

    func togglePauseRecording() {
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

    func stopRecordingFromDock() {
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

    func submitMarkerFromDock(_ text: String) {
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

    func startDockRefreshTimer() {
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
}
