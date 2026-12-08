import Foundation

/// Manages macOS Launch-at-Login registration via a standard user LaunchAgent plist
/// (`~/Library/LaunchAgents/<label>.plist`).
///
/// Using a user LaunchAgent instead of requiring a Developer ID notarized `SMAppService`
/// works reliably across ad-hoc, self-signed, and release builds, appears transparently
/// in macOS System Settings -> Login Items, and supports `--from-login-item` silent startup.
public struct LoginItemManager: Sendable {
    public static let defaultLabel = "com.silico.app"
    public static let legacyLabels: [String] = []

    public let launchAgentsDir: URL
    public let label: String

    public init(
        launchAgentsDir: URL = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents", isDirectory: true),
        label: String = LoginItemManager.defaultLabel
    ) {
        self.launchAgentsDir = launchAgentsDir
        self.label = label
    }

    public var plistURL: URL {
        launchAgentsDir.appendingPathComponent("\(label).plist")
    }

    public func isEnabled() -> Bool {
        FileManager.default.fileExists(atPath: plistURL.path)
    }

    public func readPlist() -> [String: Any]? {
        guard let data = try? Data(contentsOf: plistURL),
              let obj = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else {
            return nil
        }
        return obj
    }

    public func configuredAppPath() -> String? {
        guard let plist = readPlist(),
              let args = plist["ProgramArguments"] as? [String],
              let idx = args.firstIndex(of: "-a"),
              idx + 1 < args.count else {
            return nil
        }
        return args[idx + 1]
    }

    public func setEnabled(_ enabled: Bool, appPath: String, silent: Bool) throws {
        let fm = FileManager.default
        // Clean up any legacy label plists so login never launches two copies.
        for oldLabel in Self.legacyLabels where oldLabel != label {
            let oldURL = launchAgentsDir.appendingPathComponent("\(oldLabel).plist")
            if fm.fileExists(atPath: oldURL.path) {
                try? fm.removeItem(atPath: oldURL.path)
            }
        }

        if !enabled {
            if fm.fileExists(atPath: plistURL.path) {
                try fm.removeItem(at: plistURL)
            }
            return
        }

        try fm.createDirectory(at: launchAgentsDir, withIntermediateDirectories: true)
        var openArgs = ["/usr/bin/open"]
        if silent {
            openArgs.append("-g")
        }
        openArgs.append(contentsOf: [
            "-a",
            appPath,
            "--args",
            "--from-login-item",
        ])

        let plist: [String: Any] = [
            "Label": label,
            "ProgramArguments": openArgs,
            "RunAtLoad": true,
            "KeepAlive": false,
            "ProcessType": "Interactive",
            "LimitLoadToSessionType": ["Aqua"],
        ]
        let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        try data.write(to: plistURL, options: .atomic)
    }

    /// Resolves the best stable `.app` bundle path to register for Launch-at-Login
    /// (preferring `/Applications/Silico.app`, then `~/Applications/Silico.app`, then current bundle).
    public static func preferredInstalledAppPath(
        currentBundlePath: String = Bundle.main.bundlePath,
        homeDir: String = FileManager.default.homeDirectoryForCurrentUser.path
    ) -> String {
        let fm = FileManager.default
        let candidates = [
            "/Applications/Silico.app",
            "\(homeDir)/Applications/Silico.app",
            currentBundlePath,
        ]
        for candidate in candidates {
            if candidate.hasSuffix(".app") && fm.fileExists(atPath: candidate) {
                return candidate
            }
        }
        return currentBundlePath
    }
}
