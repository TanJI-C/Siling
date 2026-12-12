import AppKit
import Foundation

public struct IndexedApp: Equatable, Sendable, Identifiable {
    public var id: String { path }
    public var path: String
    public var bundleId: String
    public var displayName: String
    public var englishName: String
    public var pinyinFull: String
    public var pinyinInitials: String
    public var bundleShortName: String

    public init(
        path: String,
        bundleId: String,
        displayName: String,
        englishName: String,
        pinyinFull: String = "",
        pinyinInitials: String = "",
        bundleShortName: String = ""
    ) {
        self.path = path
        self.bundleId = bundleId
        self.displayName = displayName
        self.englishName = englishName
        self.pinyinFull = pinyinFull
        self.pinyinInitials = pinyinInitials
        self.bundleShortName = bundleShortName
    }

    public var frecencyKey: String {
        bundleId.isEmpty ? "app:\(path)" : "app:\(bundleId)"
    }
}

/// Fast in-memory macOS application catalog supporting localized names, English bundle names,
/// Pinyin full/initials matching, and live Spotlight refresh when apps are installed or removed.
public final class AppSearchIndex: @unchecked Sendable {
    public static func defaultSearchDirectories() -> [URL] {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return [
            URL(fileURLWithPath: "/Applications", isDirectory: true),
            URL(fileURLWithPath: "/System/Applications", isDirectory: true),
            URL(fileURLWithPath: "/System/Applications/Utilities", isDirectory: true),
            home.appendingPathComponent("Applications", isDirectory: true),
            URL(fileURLWithPath: "/System/Library/CoreServices/Applications", isDirectory: true),
        ]
    }

    public static let defaultExplicitApps: [URL] = [
        URL(fileURLWithPath: "/System/Library/CoreServices/Finder.app", isDirectory: true),
    ]

    private let directories: [URL]
    private let explicitApps: [URL]
    private let lock = NSLock()
    private var apps: [IndexedApp] = []
    private var metadataQuery: NSMetadataQuery?
    private var queryObservers: [NSObjectProtocol] = []
    private var refreshDebounceWork: DispatchWorkItem?

    public var onUpdated: (() -> Void)?

    public init(
        directories: [URL] = AppSearchIndex.defaultSearchDirectories(),
        explicitApps: [URL] = AppSearchIndex.defaultExplicitApps
    ) {
        self.directories = directories
        self.explicitApps = explicitApps
    }

    deinit {
        stopLiveMonitoring()
    }

    public var allApps: [IndexedApp] {
        lock.lock()
        defer { lock.unlock() }
        return apps
    }

    /// Synchronously scans configured directories (fast: typically 15–40ms on SSD).
    @discardableResult
    public func scanNow() -> [IndexedApp] {
        let scanned = Self.scanApps(directories: directories, explicitApps: explicitApps)
        lock.lock()
        apps = scanned
        lock.unlock()
        if let cb = onUpdated {
            DispatchQueue.main.async { cb() }
        }
        return scanned
    }

    /// Runs an asynchronous scan off the main thread.
    public func refreshAsync() {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.scanNow()
        }
    }

    /// Starts a lightweight Spotlight observer so newly installed/removed apps refresh automatically.
    public func startLiveMonitoring() {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.metadataQuery == nil else { return }
            let q = NSMetadataQuery()
            q.predicate = NSPredicate(format: "kMDItemContentType == 'com.apple.application-bundle'")
            q.searchScopes = [
                "/Applications",
                "/System/Applications",
                FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path,
            ]
            q.notificationBatchingInterval = 2.0

            let center = NotificationCenter.default
            let o1 = center.addObserver(forName: .NSMetadataQueryDidUpdate, object: q, queue: .main) { [weak self] _ in
                self?.scheduleDebouncedRefresh()
            }
            self.queryObservers = [o1]
            self.metadataQuery = q
            q.start()
        }
    }

    public func stopLiveMonitoring() {
        let q = metadataQuery
        let obs = queryObservers
        metadataQuery = nil
        queryObservers = []
        refreshDebounceWork?.cancel()
        refreshDebounceWork = nil
        for o in obs {
            NotificationCenter.default.removeObserver(o)
        }
        q?.stop()
    }

    private func scheduleDebouncedRefresh() {
        refreshDebounceWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.refreshAsync()
        }
        refreshDebounceWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0, execute: work)
    }

    /// Searches indexed applications using localized name, English name, Pinyin full/initials, and frecency.
    public func search(
        query rawQuery: String,
        frecency: FrecencyStore? = nil,
        runningBundleIds: Set<String> = [],
        limit: Int = 20
    ) -> [IndexedApp] {
        let catalog = allApps
        let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)

        if trimmed.isEmpty {
            let sorted = catalog.sorted { lhs, rhs in
                let lFrec = frecency?.score(for: lhs.frecencyKey) ?? 0
                let rFrec = frecency?.score(for: rhs.frecencyKey) ?? 0
                let lRun: Double = (!lhs.bundleId.isEmpty && runningBundleIds.contains(lhs.bundleId)) ? 8.0 : 0.0
                let rRun: Double = (!rhs.bundleId.isEmpty && runningBundleIds.contains(rhs.bundleId)) ? 8.0 : 0.0
                let lTotal = lFrec + lRun
                let rTotal = rFrec + rRun
                if abs(lTotal - rTotal) > 0.01 { return lTotal > rTotal }
                return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
            }
            return Array(sorted.prefix(limit))
        }

        var scored: [(IndexedApp, Double)] = []
        for app in catalog {
            var secondary: [String] = []
            if app.englishName.caseInsensitiveCompare(app.displayName) != .orderedSame {
                secondary.append(app.englishName)
            }
            if !app.pinyinFull.isEmpty { secondary.append(app.pinyinFull) }
            if !app.pinyinInitials.isEmpty { secondary.append(app.pinyinInitials) }
            if !app.bundleShortName.isEmpty { secondary.append(app.bundleShortName) }

            if let matchScore = FuzzyMatcher.score(query: trimmed, primary: app.displayName, secondary: secondary) {
                let frecBoost = (frecency?.score(for: app.frecencyKey) ?? 0) * 0.65
                let runBoost: Double = (!app.bundleId.isEmpty && runningBundleIds.contains(app.bundleId)) ? 4.0 : 0.0
                scored.append((app, matchScore + frecBoost + runBoost))
            }
        }

        scored.sort { lhs, rhs in
            if abs(lhs.1 - rhs.1) > 0.001 { return lhs.1 > rhs.1 }
            return lhs.0.displayName.localizedCaseInsensitiveCompare(rhs.0.displayName) == .orderedAscending
        }
        return Array(scored.prefix(limit).map(\.0))
    }

    // MARK: - Directory Scanner

    public static func scanApps(directories: [URL], explicitApps: [URL] = []) -> [IndexedApp] {
        let fm = FileManager.default
        var seenPaths = Set<String>()
        var results: [IndexedApp] = []

        func visitApp(at url: URL) {
            let stdPath = url.standardizedFileURL.path
            guard seenPaths.insert(stdPath).inserted else { return }
            guard let app = inspectAppBundle(at: url) else { return }
            results.append(app)
        }

        func walkDirectory(_ dir: URL, depth: Int) {
            guard depth <= 2 else { return }
            guard let children = try? fm.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: [.isDirectoryKey, .isPackageKey],
                options: [.skipsHiddenFiles]
            ) else {
                return
            }
            for child in children {
                let name = child.lastPathComponent
                if name.hasSuffix(".app") {
                    visitApp(at: child)
                } else if depth < 2 {
                    let values = try? child.resourceValues(forKeys: [.isDirectoryKey, .isPackageKey])
                    if values?.isDirectory == true && values?.isPackage != true {
                        walkDirectory(child, depth: depth + 1)
                    }
                }
            }
        }

        for dir in directories {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: dir.path, isDirectory: &isDir), isDir.boolValue {
                walkDirectory(dir, depth: 0)
            }
        }
        for appURL in explicitApps {
            if fm.fileExists(atPath: appURL.path) {
                visitApp(at: appURL)
            }
        }

        results.sort {
            $0.displayName.localizedCaseInsensitiveCompare($1.displayName) == .orderedAscending
        }
        return results
    }

    public static func inspectAppBundle(at url: URL) -> IndexedApp? {
        let stdURL = url.standardizedFileURL
        let fileName = stdURL.deletingPathExtension().lastPathComponent
        guard !fileName.isEmpty else { return nil }

        let infoPlistURL = stdURL.appendingPathComponent("Contents/Info.plist")
        var bundleId = ""
        var infoDisplayName = ""
        var infoBundleName = ""

        if let data = try? Data(contentsOf: infoPlistURL),
           let plist = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any] {
            // Skip pure background-only helper bundles (LSBackgroundOnly = true)
            if let bg = plist["LSBackgroundOnly"] as? Bool, bg {
                return nil
            }
            if let bgStr = plist["LSBackgroundOnly"] as? String, bgStr == "1" || bgStr.lowercased() == "true" {
                return nil
            }
            bundleId = (plist["CFBundleIdentifier"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            infoDisplayName = (plist["CFBundleDisplayName"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            infoBundleName = (plist["CFBundleName"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }

        var localized = FileManager.default.displayName(atPath: stdURL.path)
        if localized.hasSuffix(".app") {
            localized = String(localized.dropLast(4))
        }
        let displayName = localized.isEmpty ? (infoDisplayName.isEmpty ? fileName : infoDisplayName) : localized
        let englishName = !fileName.isEmpty ? fileName : (!infoDisplayName.isEmpty ? infoDisplayName : infoBundleName)

        let pinyin = FuzzyMatcher.pinyinForms(for: displayName)
        let bundleShort = bundleId.split(separator: ".").last.map(String.init) ?? ""

        return IndexedApp(
            path: stdURL.path,
            bundleId: bundleId,
            displayName: displayName,
            englishName: englishName,
            pinyinFull: pinyin.full,
            pinyinInitials: pinyin.initials,
            bundleShortName: bundleShort
        )
    }
}
