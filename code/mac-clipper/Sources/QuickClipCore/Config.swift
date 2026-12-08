import Foundation

public struct ClipperConfig: Codable, Equatable, Sendable {
    public var workspaceCheckout: String
    public var libraryRoot: String
    public var port: Int
    public var hotkeysEnabled: Bool
    public var openMode: String // "web" (default browser workbench) | "panel" (floating NSPanel)
    public var alwaysOnTop: Bool
    public var showFloatingDock: Bool
    public var followDshLifecycle: Bool
    public var autoStartWorkspace: Bool
    public var autoLaunchOnWorkspaceStart: Bool
    public var mailNotificationsEnabled: Bool
    public var doubleTapThresholdMs: Int
    public var petEnabled: Bool
    public var petId: String
    public var petSize: String // "small" | "medium" | "large"
    public var petFollowCursor: Bool
    public var petRoamEnabled: Bool

    public init(
        workspaceCheckout: String,
        libraryRoot: String,
        port: Int = 3082,
        hotkeysEnabled: Bool = true,
        openMode: String = "web",
        alwaysOnTop: Bool = true,
        showFloatingDock: Bool = true,
        followDshLifecycle: Bool = true,
        autoStartWorkspace: Bool = false,
        autoLaunchOnWorkspaceStart: Bool = true,
        mailNotificationsEnabled: Bool = true,
        doubleTapThresholdMs: Int = 420,
        petEnabled: Bool = true,
        petId: String = "yuezheng-ling",
        petSize: String = "medium",
        petFollowCursor: Bool = true,
        petRoamEnabled: Bool = false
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
        self.mailNotificationsEnabled = mailNotificationsEnabled
        self.doubleTapThresholdMs = doubleTapThresholdMs
        self.petEnabled = petEnabled
        self.petId = petId
        self.petSize = petSize
        self.petFollowCursor = petFollowCursor
        self.petRoamEnabled = petRoamEnabled
    }

    private enum CodingKeys: String, CodingKey {
        case workspaceCheckout, libraryRoot, port, hotkeysEnabled, openMode,
             alwaysOnTop, showFloatingDock, followDshLifecycle, autoStartWorkspace,
             autoLaunchOnWorkspaceStart, mailNotificationsEnabled, doubleTapThresholdMs,
             petEnabled, petId, petSize, petFollowCursor, petRoamEnabled
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.workspaceCheckout = try c.decode(String.self, forKey: .workspaceCheckout)
        self.libraryRoot = try c.decode(String.self, forKey: .libraryRoot)
        self.port = try c.decodeIfPresent(Int.self, forKey: .port) ?? 3082
        self.hotkeysEnabled = try c.decodeIfPresent(Bool.self, forKey: .hotkeysEnabled) ?? true
        self.openMode = try c.decodeIfPresent(String.self, forKey: .openMode) ?? "web"
        self.alwaysOnTop = try c.decodeIfPresent(Bool.self, forKey: .alwaysOnTop) ?? true
        self.showFloatingDock = try c.decodeIfPresent(Bool.self, forKey: .showFloatingDock) ?? true
        self.followDshLifecycle = try c.decodeIfPresent(Bool.self, forKey: .followDshLifecycle) ?? true
        self.autoStartWorkspace = try c.decodeIfPresent(Bool.self, forKey: .autoStartWorkspace) ?? false
        self.autoLaunchOnWorkspaceStart = try c.decodeIfPresent(Bool.self, forKey: .autoLaunchOnWorkspaceStart) ?? true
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
    }

    public static var configFileURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".library-quick-clip.json")
    }

    public var isLinkedWorktree: Bool {
        URL(fileURLWithPath: workspaceCheckout).standardizedFileURL.path !=
            URL(fileURLWithPath: libraryRoot).standardizedFileURL.path
    }

    public var runtimeDirectory: URL {
        let base = URL(fileURLWithPath: workspaceCheckout)
            .appendingPathComponent("data/runtime", isDirectory: true)
        let dirName = isLinkedWorktree ? "dsh-journal-\(port)" : "dsh-library"
        return base.appendingPathComponent(dirName, isDirectory: true)
    }

    public var webLogURL: URL {
        runtimeDirectory.appendingPathComponent("web-\(port).log")
    }

    public var pidFileURL: URL {
        runtimeDirectory.appendingPathComponent("web-\(port).pid")
    }

    public var launchScriptURL: URL {
        URL(fileURLWithPath: workspaceCheckout)
            .appendingPathComponent("code/dsh-workspace/launch.py")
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

    public var baseOriginURL: URL {
        URL(string: "http://127.0.0.1:\(port)")!
    }

    public var clipViewURL: URL {
        URL(string: "http://127.0.0.1:\(port)/?view=clip")!
    }

    public var quickChatViewURL: URL {
        URL(string: "http://127.0.0.1:\(port)/?view=quick-chat")!
    }

    private static let strictQueryValueAllowed: CharacterSet = {
        var cs = CharacterSet.alphanumerics
        cs.insert(charactersIn: "-._~")
        return cs
    }()

    /// URL for opening the full Web Library Workspace directly on the Quick Clip tab.
    /// Uses `#section=clip` fragment so DSH's 303 token-exchange redirect preserves it in browsers.
    public func webClipSectionURL(loginURL: URL? = nil) -> URL {
        let base = (loginURL ?? discoverLoginURL() ?? baseOriginURL).absoluteString
        let stripped = base.split(separator: "#", maxSplits: 1).first.map(String.init) ?? base
        return URL(string: stripped + "#section=clip") ?? baseOriginURL
    }

    public func webMeetingSectionURL(loginURL: URL? = nil) -> URL {
        let base = (loginURL ?? discoverLoginURL() ?? baseOriginURL).absoluteString
        let stripped = base.split(separator: "#", maxSplits: 1).first.map(String.init) ?? base
        return URL(string: stripped + "#section=meeting") ?? baseOriginURL
    }

    /// URL for opening the Web Mail Workspace (optionally jumping directly to a specific thread).
    public func webMailWorkspaceURL(loginURL: URL? = nil, threadId: String = "") -> URL {
        let base = (loginURL ?? discoverLoginURL() ?? baseOriginURL).absoluteString
        let stripped = base.split(separator: "#", maxSplits: 1).first.map(String.init) ?? base
        let trimmed = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty,
           let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: Self.strictQueryValueAllowed) {
            return URL(string: stripped + "#workspace=mail&thread=\(encoded)") ?? baseOriginURL
        }
        return URL(string: stripped + "#workspace=mail") ?? baseOriginURL
    }

    /// URL for opening Agent 工作台 (optionally jumping directly to a specific Quick Chat / Agent session).
    public func webAgentsWorkspaceURL(loginURL: URL? = nil, sessionKey: String = "") -> URL {
        let base = (loginURL ?? discoverLoginURL() ?? baseOriginURL).absoluteString
        let stripped = base.split(separator: "#", maxSplits: 1).first.map(String.init) ?? base
        let trimmed = sessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty,
           let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: Self.strictQueryValueAllowed) {
            return URL(string: stripped + "#workspace=agents&session=\(encoded)") ?? baseOriginURL
        }
        return URL(string: stripped + "#workspace=agents") ?? baseOriginURL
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
    ) -> (config: ClipperConfig, dshPid: pid_t?) {
        var cfg = base
        var dshPid: pid_t?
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
            case "--standalone":
                cfg.followDshLifecycle = false
            case "--mode":
                if i + 1 < args.count, ["web", "panel"].contains(args[i + 1]) {
                    cfg.openMode = args[i + 1]
                    i += 1
                }
            case "--show-dock":
                cfg.showFloatingDock = true
            case "--hide-dock":
                cfg.showFloatingDock = false
            default:
                break
            }
            i += 1
        }
        return (cfg, dshPid)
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
            let candidate = cursor.appendingPathComponent("code/dsh-workspace/launch.py")
            if fm.fileExists(atPath: candidate.path) {
                foundCheckout = cursor
                break
            }
            let parent = cursor.deletingLastPathComponent()
            if parent.path == cursor.path { break }
            cursor = parent
        }

        if foundCheckout == nil, let info = bundleInfo {
            if let fallbackCheckout = info["LibraryDefaultCheckout"] as? String,
               !fallbackCheckout.isEmpty,
               fm.fileExists(atPath: URL(fileURLWithPath: fallbackCheckout).appendingPathComponent("code/dsh-workspace/launch.py").path) {
                let fallbackLib = (info["LibraryDefaultRoot"] as? String).flatMap { path in
                    !path.isEmpty && fm.fileExists(atPath: URL(fileURLWithPath: path).appendingPathComponent("code/backend").path)
                        ? path
                        : nil
                }
                if let fallbackLib {
                    return (
                        URL(fileURLWithPath: fallbackCheckout).standardizedFileURL.path,
                        URL(fileURLWithPath: fallbackLib).standardizedFileURL.path
                    )
                }
                foundCheckout = URL(fileURLWithPath: fallbackCheckout)
            } else if let fallbackLib = info["LibraryDefaultRoot"] as? String,
                      !fallbackLib.isEmpty,
                      fm.fileExists(atPath: URL(fileURLWithPath: fallbackLib).appendingPathComponent("code/backend").path) {
                let libPath = URL(fileURLWithPath: fallbackLib).standardizedFileURL.path
                return (libPath, libPath)
            }
        }

        let checkoutURL = foundCheckout ?? URL(fileURLWithPath: fm.currentDirectoryPath)
        let checkout = checkoutURL.standardizedFileURL.path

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
                if fm.fileExists(atPath: URL(fileURLWithPath: mainPath).appendingPathComponent("code/backend").path) {
                    return (checkout, mainPath)
                }
            }
        }
        return (checkout, checkout)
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
                .appendingPathComponent("data/runtime/dsh-library/\(filename)"),
            URL(fileURLWithPath: libraryRoot)
                .appendingPathComponent("data/runtime/dsh-journal-\(port)/\(filename)"),
            URL(fileURLWithPath: workspaceCheckout)
                .appendingPathComponent("data/runtime/dsh-library/\(filename)"),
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
