import Foundation

public struct ClipperConfig: Codable, Equatable, Sendable {
    public var workspaceCheckout: String
    public var libraryRoot: String
    public var port: Int
    public var hotkeysEnabled: Bool
    public var openMode: String // "native" (macOS WKWebView main window) | "web" (default browser) | "panel" (floating NSPanel)
    public var alwaysOnTop: Bool
    public var showFloatingDock: Bool
    public var followDshLifecycle: Bool
    public var autoStartWorkspace: Bool
    public var autoLaunchOnWorkspaceStart: Bool
    public var launchAtLogin: Bool
    public var launchAtLoginSilently: Bool
    public var stopBackendOnQuit: Bool
    public var hibernateOnWindowClose: Bool
    public var mailNotificationsEnabled: Bool
    public var doubleTapThresholdMs: Int
    public var petEnabled: Bool
    public var petId: String
    public var petSize: String // "small" | "medium" | "large"
    public var petFollowCursor: Bool
    public var petRoamEnabled: Bool
    public var petEdgeSnapEnabled: Bool
    public var petIdleActionsEnabled: Bool
    public var petRestReminderEnabled: Bool
    public var petRestReminderIntervalMinutes: Int
    public var petRestReminderStyle: String // "gentle" | "tsundere" | "random"
    public var petRestReminderMode: String // "bubble" | "aggressive"
    public var petRestBreakDurationMinutes: Int
    public var petRestAggressiveAction: String // "auto" | extraActionId | standard state
    public var launcherEnabled: Bool
    public var launcherAnchorMode: String // "auto" | "center" | "dock"
    public var clipboardHistoryEnabled: Bool
    public var clipboardHistoryMaxItems: Int
    public var clipboardHistoryRetentionDays: Int
    public var clipboardAutoPaste: Bool
    public var screenshotHotkeysEnabled: Bool
    public var screenshotAutoDetectElements: Bool
    public var hotkeyBindings: [String: HotKeyBinding]

    public func resolvedHotKeyBinding(for action: HotKeyActionID) -> HotKeyBinding {
        if let override = hotkeyBindings[action.rawValue], override.isValid {
            return override
        }
        return action.defaultBinding
    }

    public func hotKeyHint(for action: HotKeyActionID) -> String {
        let groupEnabled: Bool
        switch action.group {
        case "clip": groupEnabled = hotkeysEnabled
        case "launcher": groupEnabled = launcherEnabled
        case "screenshot": groupEnabled = screenshotHotkeysEnabled
        default: groupEnabled = true
        }
        guard groupEnabled else { return "" }
        return resolvedHotKeyBinding(for: action).displayString
    }

    public static let defaultPetRestReminderIntervalMinutes = 45
    public static let minPetRestReminderIntervalMinutes = 1
    public static let maxPetRestReminderIntervalMinutes = 240
    public static let defaultPetRestReminderStyle = "random"
    public static let defaultPetRestReminderMode = "bubble"
    public static let defaultPetRestBreakDurationMinutes = 5
    public static let minPetRestBreakDurationMinutes = 1
    public static let maxPetRestBreakDurationMinutes = 60
    public static let defaultPetRestAggressiveAction = "auto"

    public static func clampRestReminderIntervalMinutes(_ minutes: Int) -> Int {
        min(maxPetRestReminderIntervalMinutes, max(minPetRestReminderIntervalMinutes, minutes))
    }

    public static func normalizeRestReminderStyle(_ raw: String) -> String {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return ["gentle", "tsundere", "random"].contains(clean) ? clean : defaultPetRestReminderStyle
    }

    public static func normalizeRestReminderMode(_ raw: String) -> String {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch clean {
        case "aggressive", "center", "popup", "strict":
            return "aggressive"
        case "bubble", "subtle", "gentle":
            return "bubble"
        default:
            return defaultPetRestReminderMode
        }
    }

    public static func clampRestBreakDurationMinutes(_ minutes: Int) -> Int {
        min(maxPetRestBreakDurationMinutes, max(minPetRestBreakDurationMinutes, minutes))
    }

    public static func normalizeRestAggressiveAction(_ raw: String) -> String {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if clean.isEmpty || clean == "auto" || clean == "style" || clean == "default" {
            return defaultPetRestAggressiveAction
        }
        return String(clean.prefix(64))
    }

    public init(
        workspaceCheckout: String,
        libraryRoot: String,
        port: Int = 3082,
        hotkeysEnabled: Bool = true,
        openMode: String = "native",
        alwaysOnTop: Bool = true,
        showFloatingDock: Bool = true,
        followDshLifecycle: Bool = false,
        autoStartWorkspace: Bool = true,
        autoLaunchOnWorkspaceStart: Bool = true,
        launchAtLogin: Bool = false,
        launchAtLoginSilently: Bool = true,
        stopBackendOnQuit: Bool = true,
        hibernateOnWindowClose: Bool = false,
        mailNotificationsEnabled: Bool = true,
        doubleTapThresholdMs: Int = 420,
        petEnabled: Bool = true,
        petId: String = "yuezheng-ling",
        petSize: String = "medium",
        petFollowCursor: Bool = true,
        petRoamEnabled: Bool = false,
        petEdgeSnapEnabled: Bool = true,
        petIdleActionsEnabled: Bool = true,
        petRestReminderEnabled: Bool = true,
        petRestReminderIntervalMinutes: Int = defaultPetRestReminderIntervalMinutes,
        petRestReminderStyle: String = defaultPetRestReminderStyle,
        petRestReminderMode: String = defaultPetRestReminderMode,
        petRestBreakDurationMinutes: Int = defaultPetRestBreakDurationMinutes,
        petRestAggressiveAction: String = defaultPetRestAggressiveAction,
        launcherEnabled: Bool = true,
        launcherAnchorMode: String = "auto",
        clipboardHistoryEnabled: Bool = true,
        clipboardHistoryMaxItems: Int = 200,
        clipboardHistoryRetentionDays: Int = 30,
        clipboardAutoPaste: Bool = true,
        screenshotHotkeysEnabled: Bool = true,
        screenshotAutoDetectElements: Bool = true,
        hotkeyBindings: [String: HotKeyBinding] = [:]
    ) {
        self.workspaceCheckout = workspaceCheckout
        self.libraryRoot = libraryRoot
        self.port = port
        self.hotkeysEnabled = hotkeysEnabled
        self.openMode = openMode
        self.alwaysOnTop = alwaysOnTop
        self.showFloatingDock = showFloatingDock
        self.followDshLifecycle = followDshLifecycle
        self.autoStartWorkspace = autoStartWorkspace
        self.autoLaunchOnWorkspaceStart = autoLaunchOnWorkspaceStart
        self.launchAtLogin = launchAtLogin
        self.launchAtLoginSilently = launchAtLoginSilently
        self.stopBackendOnQuit = stopBackendOnQuit
        self.hibernateOnWindowClose = hibernateOnWindowClose
        self.mailNotificationsEnabled = mailNotificationsEnabled
        self.doubleTapThresholdMs = doubleTapThresholdMs
        self.petEnabled = petEnabled
        self.petId = petId
        self.petSize = petSize
        self.petFollowCursor = petFollowCursor
        self.petRoamEnabled = petRoamEnabled
        self.petEdgeSnapEnabled = petEdgeSnapEnabled
        self.petIdleActionsEnabled = petIdleActionsEnabled
        self.petRestReminderEnabled = petRestReminderEnabled
        self.petRestReminderIntervalMinutes = Self.clampRestReminderIntervalMinutes(petRestReminderIntervalMinutes)
        self.petRestReminderStyle = Self.normalizeRestReminderStyle(petRestReminderStyle)
        self.petRestReminderMode = Self.normalizeRestReminderMode(petRestReminderMode)
        self.petRestBreakDurationMinutes = Self.clampRestBreakDurationMinutes(petRestBreakDurationMinutes)
        self.petRestAggressiveAction = Self.normalizeRestAggressiveAction(petRestAggressiveAction)
        self.launcherEnabled = launcherEnabled
        self.launcherAnchorMode = ["auto", "center", "dock"].contains(launcherAnchorMode) ? launcherAnchorMode : "auto"
        self.clipboardHistoryEnabled = clipboardHistoryEnabled
        self.clipboardHistoryMaxItems = min(1000, max(20, clipboardHistoryMaxItems))
        self.clipboardHistoryRetentionDays = min(365, max(1, clipboardHistoryRetentionDays))
        self.clipboardAutoPaste = clipboardAutoPaste
        self.screenshotHotkeysEnabled = screenshotHotkeysEnabled
        self.screenshotAutoDetectElements = screenshotAutoDetectElements
        self.hotkeyBindings = hotkeyBindings.filter { HotKeyActionID(rawValue: $0.key) != nil && $0.value.isValid }
    }

    private enum CodingKeys: String, CodingKey {
        case workspaceCheckout, libraryRoot, port, hotkeysEnabled, openMode,
             alwaysOnTop, showFloatingDock, followDshLifecycle, autoStartWorkspace,
             autoLaunchOnWorkspaceStart, launchAtLogin, launchAtLoginSilently,
             stopBackendOnQuit, hibernateOnWindowClose, mailNotificationsEnabled, doubleTapThresholdMs,
             petEnabled, petId, petSize, petFollowCursor, petRoamEnabled,
             petEdgeSnapEnabled, petIdleActionsEnabled,
             petRestReminderEnabled, petRestReminderIntervalMinutes, petRestReminderStyle,
             petRestReminderMode, petRestBreakDurationMinutes, petRestAggressiveAction,
             launcherEnabled, launcherAnchorMode, clipboardHistoryEnabled,
             clipboardHistoryMaxItems, clipboardHistoryRetentionDays, clipboardAutoPaste,
             screenshotHotkeysEnabled, screenshotAutoDetectElements, hotkeyBindings
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.workspaceCheckout = try c.decode(String.self, forKey: .workspaceCheckout)
        self.libraryRoot = try c.decode(String.self, forKey: .libraryRoot)
        self.port = try c.decodeIfPresent(Int.self, forKey: .port) ?? 3082
        self.hotkeysEnabled = try c.decodeIfPresent(Bool.self, forKey: .hotkeysEnabled) ?? true
        let rawOpenMode = (try c.decodeIfPresent(String.self, forKey: .openMode) ?? "native")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        self.openMode = ["native", "web", "panel"].contains(rawOpenMode) ? rawOpenMode : "web"
        self.alwaysOnTop = try c.decodeIfPresent(Bool.self, forKey: .alwaysOnTop) ?? true
        self.showFloatingDock = try c.decodeIfPresent(Bool.self, forKey: .showFloatingDock) ?? true
        self.followDshLifecycle = try c.decodeIfPresent(Bool.self, forKey: .followDshLifecycle) ?? false
        self.autoStartWorkspace = try c.decodeIfPresent(Bool.self, forKey: .autoStartWorkspace) ?? true
        self.autoLaunchOnWorkspaceStart = try c.decodeIfPresent(Bool.self, forKey: .autoLaunchOnWorkspaceStart) ?? true
        self.launchAtLogin = try c.decodeIfPresent(Bool.self, forKey: .launchAtLogin) ?? false
        self.launchAtLoginSilently = try c.decodeIfPresent(Bool.self, forKey: .launchAtLoginSilently) ?? true
        self.stopBackendOnQuit = try c.decodeIfPresent(Bool.self, forKey: .stopBackendOnQuit) ?? true
        self.hibernateOnWindowClose = try c.decodeIfPresent(Bool.self, forKey: .hibernateOnWindowClose) ?? false
        self.mailNotificationsEnabled = try c.decodeIfPresent(Bool.self, forKey: .mailNotificationsEnabled) ?? true
        self.doubleTapThresholdMs = try c.decodeIfPresent(Int.self, forKey: .doubleTapThresholdMs) ?? 420
        self.petEnabled = try c.decodeIfPresent(Bool.self, forKey: .petEnabled) ?? true
        let rawPetId = (try c.decodeIfPresent(String.self, forKey: .petId) ?? "yuezheng-ling")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        self.petId = rawPetId.isEmpty ? "yuezheng-ling" : rawPetId
        let rawSize = (try c.decodeIfPresent(String.self, forKey: .petSize) ?? "medium")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        self.petSize = ["small", "medium", "large"].contains(rawSize) ? rawSize : "medium"
        self.petFollowCursor = try c.decodeIfPresent(Bool.self, forKey: .petFollowCursor) ?? true
        self.petRoamEnabled = try c.decodeIfPresent(Bool.self, forKey: .petRoamEnabled) ?? false
        self.petEdgeSnapEnabled = try c.decodeIfPresent(Bool.self, forKey: .petEdgeSnapEnabled) ?? true
        self.petIdleActionsEnabled = try c.decodeIfPresent(Bool.self, forKey: .petIdleActionsEnabled) ?? true
        self.petRestReminderEnabled = try c.decodeIfPresent(Bool.self, forKey: .petRestReminderEnabled) ?? true
        let rawRestInterval = try c.decodeIfPresent(Int.self, forKey: .petRestReminderIntervalMinutes) ?? Self.defaultPetRestReminderIntervalMinutes
        self.petRestReminderIntervalMinutes = Self.clampRestReminderIntervalMinutes(rawRestInterval)
        let rawRestStyle = try c.decodeIfPresent(String.self, forKey: .petRestReminderStyle) ?? Self.defaultPetRestReminderStyle
        self.petRestReminderStyle = Self.normalizeRestReminderStyle(rawRestStyle)
        let rawRestMode = try c.decodeIfPresent(String.self, forKey: .petRestReminderMode) ?? Self.defaultPetRestReminderMode
        self.petRestReminderMode = Self.normalizeRestReminderMode(rawRestMode)
        let rawBreakMins = try c.decodeIfPresent(Int.self, forKey: .petRestBreakDurationMinutes) ?? Self.defaultPetRestBreakDurationMinutes
        self.petRestBreakDurationMinutes = Self.clampRestBreakDurationMinutes(rawBreakMins)
        let rawAggressiveAction = try c.decodeIfPresent(String.self, forKey: .petRestAggressiveAction) ?? Self.defaultPetRestAggressiveAction
        self.petRestAggressiveAction = Self.normalizeRestAggressiveAction(rawAggressiveAction)
        self.launcherEnabled = try c.decodeIfPresent(Bool.self, forKey: .launcherEnabled) ?? true
        let rawAnchor = (try c.decodeIfPresent(String.self, forKey: .launcherAnchorMode) ?? "auto")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        self.launcherAnchorMode = ["auto", "center", "dock"].contains(rawAnchor) ? rawAnchor : "auto"
        self.clipboardHistoryEnabled = try c.decodeIfPresent(Bool.self, forKey: .clipboardHistoryEnabled) ?? true
        let rawMaxItems = try c.decodeIfPresent(Int.self, forKey: .clipboardHistoryMaxItems) ?? 200
        self.clipboardHistoryMaxItems = min(1000, max(20, rawMaxItems))
        let rawRetention = try c.decodeIfPresent(Int.self, forKey: .clipboardHistoryRetentionDays) ?? 30
        self.clipboardHistoryRetentionDays = min(365, max(1, rawRetention))
        self.clipboardAutoPaste = try c.decodeIfPresent(Bool.self, forKey: .clipboardAutoPaste) ?? true
        self.screenshotHotkeysEnabled = try c.decodeIfPresent(Bool.self, forKey: .screenshotHotkeysEnabled) ?? true
        self.screenshotAutoDetectElements = try c.decodeIfPresent(Bool.self, forKey: .screenshotAutoDetectElements) ?? true
        let rawBindings = try c.decodeIfPresent([String: HotKeyBinding].self, forKey: .hotkeyBindings) ?? [:]
        self.hotkeyBindings = rawBindings.filter { HotKeyActionID(rawValue: $0.key) != nil && $0.value.isValid }
    }

    public static var configFileURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".siling.json")
    }

    private static func hasExactDirEntry(_ name: String, in parent: URL) -> Bool {
        let fm = FileManager.default
        guard let entries = try? fm.contentsOfDirectory(atPath: parent.path),
              entries.contains(name) else {
            return false
        }
        var isDir: ObjCBool = false
        return fm.fileExists(atPath: parent.appendingPathComponent(name).path, isDirectory: &isDir) && isDir.boolValue
    }

    private static func launchScriptPath(in checkout: URL) -> URL? {
        let fm = FileManager.default
        for rel in ["apps/workspace/launch.py", "code/dsh-workspace/launch.py"] {
            let candidate = checkout.appendingPathComponent(rel)
            if fm.fileExists(atPath: candidate.path) {
                return candidate
            }
        }
        return nil
    }

    private static func resolveSilingHome(for checkout: URL) -> URL {
        let fm = FileManager.default
        if let envHome = ProcessInfo.processInfo.environment["SILING_HOME"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envHome.isEmpty {
            return URL(fileURLWithPath: envHome).standardizedFileURL
        }
        let dataContainer = checkout.appendingPathComponent("Data", isDirectory: true)
        if hasExactDirEntry("Data", in: checkout) && (
            fm.fileExists(atPath: dataContainer.appendingPathComponent("data").path) ||
            fm.fileExists(atPath: dataContainer.appendingPathComponent("papers").path) ||
            fm.fileExists(atPath: dataContainer.appendingPathComponent("具身学习日志").path) ||
            fm.fileExists(atPath: dataContainer.appendingPathComponent("普通笔记").path)
        ) {
            return dataContainer.standardizedFileURL
        }
        if fm.fileExists(atPath: checkout.appendingPathComponent("papers").path) ||
           fm.fileExists(atPath: checkout.appendingPathComponent("data/runtime/siling.db").path) ||
           (fm.fileExists(atPath: checkout.appendingPathComponent("code/backend").path) &&
            !fm.fileExists(atPath: checkout.appendingPathComponent("services/library-api").path)) {
            return checkout.standardizedFileURL
        }
        return dataContainer.standardizedFileURL
    }

    public var isLinkedWorktree: Bool {
        let fm = FileManager.default
        let checkoutURL = URL(fileURLWithPath: workspaceCheckout).standardizedFileURL
        let gitEntry = checkoutURL.appendingPathComponent(".git")
        var isDir: ObjCBool = false
        if fm.fileExists(atPath: gitEntry.path, isDirectory: &isDir) {
            if isDir.boolValue {
                return false
            }
            if let content = try? String(contentsOf: gitEntry, encoding: .utf8),
               content.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("gitdir:") {
                return true
            }
        }
        let libPath = URL(fileURLWithPath: libraryRoot).standardizedFileURL.path
        let dataPath = checkoutURL.appendingPathComponent("Data").standardizedFileURL.path
        return checkoutURL.path != libPath && libPath != dataPath
    }

    public var runtimeDirectory: URL {
        let libBase = URL(fileURLWithPath: libraryRoot)
            .appendingPathComponent("data/runtime", isDirectory: true)
        let dirName = isLinkedWorktree ? "dsh-worktree-\(port)" : "dsh-siling"
        return libBase.appendingPathComponent(dirName, isDirectory: true)
    }

    public var webLogURL: URL {
        runtimeDirectory.appendingPathComponent("web-\(port).log")
    }

    public var pidFileURL: URL {
        runtimeDirectory.appendingPathComponent("web-\(port).pid")
    }

    public var launchScriptURL: URL {
        let checkoutURL = URL(fileURLWithPath: workspaceCheckout)
        return Self.launchScriptPath(in: checkoutURL)
            ?? checkoutURL.appendingPathComponent("apps/workspace/launch.py")
    }

    public var offlineQueueURL: URL {
        URL(fileURLWithPath: libraryRoot)
            .appendingPathComponent("data/runtime/clips/pending-native.jsonl")
    }

    public var recorderBridgeFileURL: URL {
        URL(fileURLWithPath: libraryRoot)
            .appendingPathComponent("data/runtime/meetings/recorder-bridge.json")
    }

    public var fallbackMeetingsDirURL: URL {
        URL(fileURLWithPath: libraryRoot)
            .appendingPathComponent("data/runtime/meetings", isDirectory: true)
    }

    public var clipboardHistoryDirURL: URL {
        URL(fileURLWithPath: libraryRoot)
            .appendingPathComponent("data/runtime/clipboard", isDirectory: true)
    }

    public var launcherFrecencyFileURL: URL {
        URL(fileURLWithPath: libraryRoot)
            .appendingPathComponent("data/runtime/launcher-frecency.json")
    }

    public var baseOriginURL: URL {
        URL(string: "http://127.0.0.1:\(port)")!
    }

    public var clipViewURL: URL {
        URL(string: "http://127.0.0.1:\(port)/?view=clip")!
    }

    public var quickChatViewURL: URL {
        URL(string: "http://127.0.0.1:\(port)/?view=quick-chat")!
    }

    public var scratchpadViewURL: URL {
        URL(string: "http://127.0.0.1:\(port)/?view=scratchpad")!
    }

    private static let strictQueryValueAllowed: CharacterSet = {
        var cs = CharacterSet.alphanumerics
        cs.insert(charactersIn: "-._~")
        return cs
    }()

    public var isNativeWindowMode: Bool {
        openMode == "native"
    }

    public static let clipSectionFragment = "#section=clip"
    public static let meetingSectionFragment = "#section=meeting"
    public static let scratchpadSectionFragment = "#section=scratchpad"

    public static func scratchpadWorkspaceFragment(pageId: String = "") -> String {
        let trimmed = pageId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty,
           let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: Self.strictQueryValueAllowed) {
            return "#workspace=library&section=scratchpad&page=\(encoded)"
        }
        return "#workspace=library&section=scratchpad"
    }

    public static func libraryNoteFragment(target: String, docId: String = "") -> String {
        let section = target == "journal" ? "journal" : "notes"
        let trimmed = docId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty,
           let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: Self.strictQueryValueAllowed) {
            return "#workspace=library&section=\(section)&doc=\(encoded)"
        }
        return "#workspace=library&section=\(section)"
    }

    public static func mailWorkspaceFragment(threadId: String = "") -> String {
        let trimmed = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty,
           let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: Self.strictQueryValueAllowed) {
            return "#workspace=mail&thread=\(encoded)"
        }
        return "#workspace=mail"
    }

    public static func agentsWorkspaceFragment(sessionKey: String = "") -> String {
        let trimmed = sessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty,
           let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: Self.strictQueryValueAllowed) {
            return "#workspace=agents&session=\(encoded)"
        }
        return "#workspace=agents"
    }

    /// URL for loading the workspace directly inside the native WKWebView (after owner cookies are injected).
    public func workspaceURL(fragment: String = "") -> URL {
        let trimmed = fragment.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return URL(string: "http://127.0.0.1:\(port)/") ?? baseOriginURL
        }
        let hash = trimmed.hasPrefix("#") ? trimmed : "#\(trimmed)"
        return URL(string: "http://127.0.0.1:\(port)/\(hash)") ?? baseOriginURL
    }

    /// URL for opening the full Web Library Workspace directly on the Quick Clip tab.
    /// Uses `#section=clip` fragment so DSH's 303 token-exchange redirect preserves it in browsers.
    public func webClipSectionURL(loginURL: URL? = nil) -> URL {
        let base = (loginURL ?? discoverLoginURL() ?? baseOriginURL).absoluteString
        let stripped = base.split(separator: "#", maxSplits: 1).first.map(String.init) ?? base
        return URL(string: stripped + Self.clipSectionFragment) ?? baseOriginURL
    }

    public func webMeetingSectionURL(loginURL: URL? = nil) -> URL {
        let base = (loginURL ?? discoverLoginURL() ?? baseOriginURL).absoluteString
        let stripped = base.split(separator: "#", maxSplits: 1).first.map(String.init) ?? base
        return URL(string: stripped + Self.meetingSectionFragment) ?? baseOriginURL
    }

    /// URL for opening the Web Mail Workspace (optionally jumping directly to a specific thread).
    public func webMailWorkspaceURL(loginURL: URL? = nil, threadId: String = "") -> URL {
        let base = (loginURL ?? discoverLoginURL() ?? baseOriginURL).absoluteString
        let stripped = base.split(separator: "#", maxSplits: 1).first.map(String.init) ?? base
        return URL(string: stripped + Self.mailWorkspaceFragment(threadId: threadId)) ?? baseOriginURL
    }

    /// URL for opening Agent 工作台 (optionally jumping directly to a specific Quick Chat / Agent session).
    public func webAgentsWorkspaceURL(loginURL: URL? = nil, sessionKey: String = "") -> URL {
        let base = (loginURL ?? discoverLoginURL() ?? baseOriginURL).absoluteString
        let stripped = base.split(separator: "#", maxSplits: 1).first.map(String.init) ?? base
        return URL(string: stripped + Self.agentsWorkspaceFragment(sessionKey: sessionKey)) ?? baseOriginURL
    }

    public static func discover(executablePath: String? = nil) -> ClipperConfig {
        if let saved = loadSavedConfig() {
            return saved
        }
        let detected = detectPaths(from: executablePath ?? Bundle.main.bundlePath)
        let linked = detected.checkout != detected.library
        let defaultPort = linked ? 3082 : 3081
        return ClipperConfig(
            workspaceCheckout: detected.checkout,
            libraryRoot: detected.library,
            port: defaultPort
        )
    }

    public static func parseCLIArgs(
        _ args: [String],
        base: ClipperConfig
    ) -> (
        config: ClipperConfig,
        dshPid: pid_t?,
        openWorkspaceOnLaunch: Bool,
        initialWorkspaceFragment: String?,
        launchedFromLoginItem: Bool,
        explicitFollowerMode: Bool,
        openSettingsOnLaunch: Bool
    ) {
        var cfg = base
        var dshPid: pid_t?
        var openWorkspaceOnLaunch = false
        var initialWorkspaceFragment: String?
        var launchedFromLoginItem = false
        var explicitFollowerMode = false
        var openSettingsOnLaunch = false
        var i = 1
        while i < args.count {
            let arg = args[i]
            switch arg {
            case "--port":
                if i + 1 < args.count, let p = Int(args[i + 1]), p > 0 {
                    cfg.port = p
                    i += 1
                }
            case "--workspace":
                if i + 1 < args.count {
                    cfg.workspaceCheckout = args[i + 1]
                    i += 1
                }
            case "--library":
                if i + 1 < args.count {
                    cfg.libraryRoot = args[i + 1]
                    i += 1
                }
            case "--dsh-pid":
                if i + 1 < args.count, let pid = Int32(args[i + 1]), pid > 0 {
                    dshPid = pid
                    i += 1
                }
            case "--follow-dsh":
                cfg.followDshLifecycle = true
                cfg.autoStartWorkspace = false
                explicitFollowerMode = true
            case "--standalone":
                cfg.followDshLifecycle = false
            case "--mode":
                if i + 1 < args.count, ["native", "web", "panel"].contains(args[i + 1]) {
                    cfg.openMode = args[i + 1]
                    i += 1
                }
            case "--open-workspace":
                openWorkspaceOnLaunch = true
            case "--workspace-hash":
                if i + 1 < args.count {
                    initialWorkspaceFragment = args[i + 1]
                    openWorkspaceOnLaunch = true
                    i += 1
                }
            case "--from-login-item":
                launchedFromLoginItem = true
            case "--open-settings":
                openSettingsOnLaunch = true
            case "--show-dock":
                cfg.showFloatingDock = true
            case "--hide-dock":
                cfg.showFloatingDock = false
            default:
                break
            }
            i += 1
        }
        return (
            cfg,
            dshPid,
            openWorkspaceOnLaunch,
            initialWorkspaceFragment,
            launchedFromLoginItem,
            explicitFollowerMode,
            openSettingsOnLaunch
        )
    }

    public static func loadSavedConfig(from url: URL = configFileURL) -> ClipperConfig? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(ClipperConfig.self, from: data)
    }

    public func save(to url: URL = configFileURL) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(self)
        try data.write(to: url, options: .atomic)
    }

    public static func detectPaths(
        from startPath: String,
        bundleInfo: [String: Any]? = Bundle.main.infoDictionary
    ) -> (checkout: String, library: String) {
        let fm = FileManager.default
        var cursor = URL(fileURLWithPath: startPath).standardizedFileURL
        if !cursor.hasDirectoryPath {
            cursor.deleteLastPathComponent()
        }

        var foundCheckout: URL?
        for _ in 0..<10 {
            if launchScriptPath(in: cursor) != nil {
                foundCheckout = cursor
                break
            }
            let parent = cursor.deletingLastPathComponent()
            if parent.path == cursor.path { break }
            cursor = parent
        }

        if foundCheckout == nil, let info = bundleInfo {
            if let fallbackCheckout = info["SilingDefaultCheckout"] as? String,
               !fallbackCheckout.isEmpty,
               launchScriptPath(in: URL(fileURLWithPath: fallbackCheckout)) != nil {
                let checkoutURL = URL(fileURLWithPath: fallbackCheckout).standardizedFileURL
                if let fallbackLib = info["SilingDefaultRoot"] as? String,
                   !fallbackLib.isEmpty {
                    let libURL = URL(fileURLWithPath: fallbackLib).standardizedFileURL
                    if fm.fileExists(atPath: libURL.appendingPathComponent("data").path) ||
                       fm.fileExists(atPath: libURL.appendingPathComponent("papers").path) ||
                       fm.fileExists(atPath: libURL.appendingPathComponent("services/library-api").path) ||
                       fm.fileExists(atPath: libURL.appendingPathComponent("code/backend").path) {
                        return (checkoutURL.path, libURL.path)
                    }
                }
                foundCheckout = checkoutURL
            } else if let fallbackLib = info["SilingDefaultRoot"] as? String,
                      !fallbackLib.isEmpty {
                let libURL = URL(fileURLWithPath: fallbackLib).standardizedFileURL
                if fm.fileExists(atPath: libURL.appendingPathComponent("services/library-api").path) ||
                   fm.fileExists(atPath: libURL.appendingPathComponent("code/backend").path) {
                    return (libURL.path, resolveSilingHome(for: libURL).path)
                }
            }
        }

        let checkoutURL = foundCheckout ?? URL(fileURLWithPath: fm.currentDirectoryPath)
        let checkout = checkoutURL.standardizedFileURL.path

        if hasExactDirEntry("Data", in: checkoutURL) {
            let dataContainer = checkoutURL.appendingPathComponent("Data", isDirectory: true)
            if fm.fileExists(atPath: dataContainer.appendingPathComponent("data").path) ||
               fm.fileExists(atPath: dataContainer.appendingPathComponent("papers").path) {
                return (checkout, dataContainer.standardizedFileURL.path)
            }
        }
        if fm.fileExists(atPath: checkoutURL.appendingPathComponent("papers").path) {
            return (checkout, checkout)
        }
        let gitFile = checkoutURL.appendingPathComponent(".git")
        if let content = try? String(contentsOf: gitFile, encoding: .utf8),
           content.hasPrefix("gitdir:") {
            let rel = content.dropFirst("gitdir:".count).trimmingCharacters(in: .whitespacesAndNewlines)
            let gitDirURL = URL(fileURLWithPath: rel, relativeTo: checkoutURL).standardizedFileURL
            let parts = gitDirURL.pathComponents
            if let idx = parts.lastIndex(of: ".git"), idx > 0 {
                let mainPath = NSString.path(withComponents: Array(parts[0..<idx]))
                let mainURL = URL(fileURLWithPath: mainPath)
                if fm.fileExists(atPath: mainURL.appendingPathComponent("services/library-api").path) ||
                   fm.fileExists(atPath: mainURL.appendingPathComponent("code/backend").path) {
                    return (checkout, resolveSilingHome(for: mainURL).path)
                }
            }
        }
        return (checkout, resolveSilingHome(for: checkoutURL).path)
    }

    public static func parseLatestLoginURL(from logText: String, port: Int) -> URL? {
        let pattern = #"^dsh web: (http://127\.0\.0\.1:\#(port)/\S*)"#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.anchorsMatchLines]) else {
            return nil
        }
        let range = NSRange(logText.startIndex..<logText.endIndex, in: logText)
        let matches = regex.matches(in: logText, options: [], range: range)
        guard let last = matches.last,
              last.numberOfRanges >= 2,
              let urlRange = Range(last.range(at: 1), in: logText) else {
            return nil
        }
        return URL(string: String(logText[urlRange]))
    }

    private func candidateRuntimeFiles(filename: String) -> [URL] {
        let candidates: [URL] = [
            runtimeDirectory.appendingPathComponent(filename),
            URL(fileURLWithPath: libraryRoot)
                .appendingPathComponent("data/runtime/dsh-siling/\(filename)"),
            URL(fileURLWithPath: libraryRoot)
                .appendingPathComponent("data/runtime/dsh-worktree-\(port)/\(filename)"),
            URL(fileURLWithPath: workspaceCheckout)
                .appendingPathComponent("data/runtime/dsh-siling/\(filename)"),
        ]
        var seen = Set<String>()
        return candidates.filter { seen.insert($0.standardizedFileURL.path).inserted }
    }

    public func discoverLoginURL() -> URL? {
        for candidate in candidateRuntimeFiles(filename: "web-\(port).log") {
            if let text = try? String(contentsOf: candidate, encoding: .utf8),
               let url = Self.parseLatestLoginURL(from: text, port: port) {
                return url
            }
        }
        return nil
    }

    public func discoverDshPid() -> pid_t? {
        for candidate in candidateRuntimeFiles(filename: "web-\(port).pid") {
            if let text = try? String(contentsOf: candidate, encoding: .utf8),
               let pid = Int32(text.trimmingCharacters(in: .whitespacesAndNewlines)),
               pid > 0 {
                return pid
            }
        }
        return nil
    }
}
