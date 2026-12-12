import Foundation

public struct FileSearchResult: Equatable, Sendable, Identifiable {
    public var id: String { path }
    public var path: String
    public var name: String
    public var parentDisplayPath: String
    public var isDirectory: Bool
    public var fileSize: Int64
    public var modifiedAt: Date?
    public var lastUsedAt: Date?
    public var contentType: String

    public init(
        path: String,
        name: String? = nil,
        parentDisplayPath: String? = nil,
        isDirectory: Bool = false,
        fileSize: Int64 = 0,
        modifiedAt: Date? = nil,
        lastUsedAt: Date? = nil,
        contentType: String = ""
    ) {
        let std = URL(fileURLWithPath: path).standardizedFileURL
        self.path = std.path
        self.name = name ?? std.lastPathComponent
        self.parentDisplayPath = parentDisplayPath ?? Self.abbreviateParentPath(of: std)
        self.isDirectory = isDirectory
        self.fileSize = fileSize
        self.modifiedAt = modifiedAt
        self.lastUsedAt = lastUsedAt
        self.contentType = contentType
    }

    public var frecencyKey: String { "file:\(path)" }

    public static func abbreviateParentPath(of fileURL: URL, homeDir: String = NSHomeDirectory()) -> String {
        let parent = fileURL.deletingLastPathComponent().path
        if parent == homeDir {
            return "~"
        }
        if parent.hasPrefix(homeDir + "/") {
            return "~" + String(parent.dropFirst(homeDir.count))
        }
        return parent
    }
}

/// Pure, deterministic filtering and ranking helper for file search results.
public enum FileSearchRanker {
    private static let noisyPathSegments: [String] = [
        "/Library/Caches/",
        "/Library/Containers/",
        "/Library/Group Containers/",
        "/Library/Logs/",
        "/Library/Saved Application State/",
        "/Library/WebKit/",
        "/Library/Cookies/",
        "/Library/Preferences/",
        "/Library/Application Support/Google/Chrome/",
        "/Library/Application Support/Code/Cache/",
        "/Library/Application Support/Code/CachedData/",
        "/.git/",
        "/node_modules/",
        "/.Trash/",
        "/__pycache__/",
        "/.venv/",
        "/DerivedData/",
        "/.build/",
        "/.cache/",
        "/.npm/",
    ]

    public static func isNoisyPath(_ path: String, query: String = "") -> Bool {
        let lowerQuery = query.lowercased()
        let baseName = URL(fileURLWithPath: path).lastPathComponent
        if baseName == ".DS_Store" || baseName == "Thumbs.db" {
            return true
        }
        if path.hasSuffix(".app") || path.contains(".app/") {
            return true
        }
        for segment in noisyPathSegments {
            if path.contains(segment) {
                let keyword = segment.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
                if lowerQuery.isEmpty || !lowerQuery.contains(keyword) {
                    return true
                }
            }
        }
        // Skip hidden dotfiles/dotdirs unless user explicitly types a dot
        if !lowerQuery.contains(".") {
            let comps = path.split(separator: "/")
            for c in comps where c.hasPrefix(".") && c != ".siling.json" {
                return true
            }
        }
        return false
    }

    public static func rank(
        candidates: [FileSearchResult],
        query rawQuery: String,
        frecency: FrecencyStore? = nil,
        homeDir: String = NSHomeDirectory(),
        now: Date = Date(),
        limit: Int = 36
    ) -> [FileSearchResult] {
        let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        var seen = Set<String>()
        var scored: [(FileSearchResult, Double)] = []

        for item in candidates {
            guard seen.insert(item.path).inserted else { continue }
            guard !isNoisyPath(item.path, query: trimmed) else { continue }

            let matchScore: Double
            if trimmed.isEmpty {
                matchScore = 40.0
            } else {
                let pinyin = FuzzyMatcher.pinyinForms(for: item.name)
                var secondary: [String] = [item.parentDisplayPath]
                if !pinyin.full.isEmpty { secondary.insert(pinyin.full, at: 0) }
                if !pinyin.initials.isEmpty { secondary.insert(pinyin.initials, at: 1) }
                guard let s = FuzzyMatcher.score(query: trimmed, primary: item.name, secondary: secondary) else {
                    continue
                }
                matchScore = s
            }

            // Recency bonus from lastUsedAt or modifiedAt
            let refDate = item.lastUsedAt ?? item.modifiedAt
            let recencyBonus: Double
            if let refDate {
                let ageDays = max(0, now.timeIntervalSince(refDate) / 86_400.0)
                recencyBonus = max(0, 22.0 - log2(ageDays + 1.0) * 4.5)
            } else {
                recencyBonus = 0
            }

            // Shallow path preference inside user home
            let relPath = item.path.hasPrefix(homeDir + "/") ? String(item.path.dropFirst(homeDir.count + 1)) : item.path
            let depth = relPath.split(separator: "/").count
            let depthPenalty = min(14.0, Double(max(0, depth - 2)) * 1.6)

            let frecBoost = (frecency?.score(for: item.frecencyKey, at: now) ?? 0) * 0.7
            let folderNudge: Double = item.isDirectory ? 2.5 : 0.0

            let total = matchScore + recencyBonus + frecBoost + folderNudge - depthPenalty
            scored.append((item, total))
        }

        scored.sort { lhs, rhs in
            if abs(lhs.1 - rhs.1) > 0.001 { return lhs.1 > rhs.1 }
            let lDate = lhs.0.lastUsedAt ?? lhs.0.modifiedAt ?? .distantPast
            let rDate = rhs.0.lastUsedAt ?? rhs.0.modifiedAt ?? .distantPast
            if lDate != rDate { return lDate > rDate }
            return lhs.0.name.localizedCaseInsensitiveCompare(rhs.0.name) == .orderedAscending
        }

        return Array(scored.prefix(limit).map(\.0))
    }

    /// Scans recent top-level/shallow files in user folders (Desktop, Documents, Downloads, and extra roots)
    /// as an instant (<15ms) fallback and recent-files list that also works with Pinyin queries.
    public static func scanQuickRecentFiles(
        extraRoots: [URL] = [],
        homeDir: URL = FileManager.default.homeDirectoryForCurrentUser,
        limit: Int = 80
    ) -> [FileSearchResult] {
        let fm = FileManager.default
        let baseRoots: [URL] = [
            homeDir.appendingPathComponent("Desktop", isDirectory: true),
            homeDir.appendingPathComponent("Documents", isDirectory: true),
            homeDir.appendingPathComponent("Downloads", isDirectory: true),
        ] + extraRoots

        var seenRoots = Set<String>()
        let roots = baseRoots.filter { seenRoots.insert($0.standardizedFileURL.path).inserted }
        var out: [FileSearchResult] = []
        let keys: Set<URLResourceKey> = [
            .isDirectoryKey, .isPackageKey, .fileSizeKey,
            .contentModificationDateKey, .contentAccessDateKey, .typeIdentifierKey,
        ]

        func collect(_ dir: URL, depth: Int) {
            guard depth <= 1, out.count < limit * 3 else { return }
            guard let items = try? fm.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: Array(keys),
                options: [.skipsHiddenFiles]
            ) else { return }

            for item in items {
                let stdPath = item.standardizedFileURL.path
                if isNoisyPath(stdPath) { continue }
                let vals = try? item.resourceValues(forKeys: keys)
                let isDir = vals?.isDirectory ?? false
                let isPkg = vals?.isPackage ?? false
                out.append(FileSearchResult(
                    path: stdPath,
                    isDirectory: isDir && !isPkg,
                    fileSize: Int64(vals?.fileSize ?? 0),
                    modifiedAt: vals?.contentModificationDate,
                    lastUsedAt: vals?.contentAccessDate,
                    contentType: vals?.typeIdentifier ?? ""
                ))
                if isDir && !isPkg && depth < 1 {
                    collect(item, depth: depth + 1)
                }
            }
        }

        for root in roots {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: root.path, isDirectory: &isDir), isDir.boolValue {
                collect(root, depth: 0)
            }
        }

        return rank(candidates: out, query: "", homeDir: homeDir.path, limit: limit)
    }
}

/// Native macOS Spotlight (`NSMetadataQuery`) file search engine with debouncing, noise filtering,
/// recent-file bootstrapping, and instant cancellation on subsequent keystrokes.
public final class FileSearchEngine: @unchecked Sendable {
    private let extraScopes: [URL]
    private weak var frecency: FrecencyStore?

    private var activeQuery: NSMetadataQuery?
    private var observers: [NSObjectProtocol] = []
    private var debounceWork: DispatchWorkItem?
    private var currentRequestId: UInt64 = 0
    private var cachedRecentFiles: [FileSearchResult] = []
    private var lastRecentRefresh: Date = .distantPast

    public init(extraScopes: [URL] = [], frecency: FrecencyStore? = nil) {
        self.extraScopes = extraScopes
        self.frecency = frecency
    }

    deinit {
        cancel()
    }

    public func cancel() {
        debounceWork?.cancel()
        debounceWork = nil
        teardownQuery()
    }

    /// Returns cached recent files immediately and refreshes them asynchronously if stale.
    public func recentFiles(limit: Int = 24, onFresh: (([FileSearchResult]) -> Void)? = nil) -> [FileSearchResult] {
        let now = Date()
        if now.timeIntervalSince(lastRecentRefresh) > 20 || cachedRecentFiles.isEmpty {
            lastRecentRefresh = now
            let scopes = extraScopes
            let frec = frecency
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                let scanned = FileSearchRanker.scanQuickRecentFiles(extraRoots: scopes, limit: max(60, limit * 2))
                let ranked = FileSearchRanker.rank(candidates: scanned, query: "", frecency: frec, limit: limit)
                DispatchQueue.main.async {
                    guard let self else { return }
                    self.cachedRecentFiles = scanned
                    onFresh?(ranked)
                }
            }
        }
        return FileSearchRanker.rank(candidates: cachedRecentFiles, query: "", frecency: frecency, limit: limit)
    }

    /// Searches local files using macOS Spotlight (`NSMetadataQuery`), immediately returning any
    /// fast matches from the recent-files cache (including Pinyin hits) while Spotlight streams full matches.
    public func search(
        query rawQuery: String,
        limit: Int = 36,
        debounceMs: Int = 85,
        onResults: @escaping (_ results: [FileSearchResult], _ isFinal: Bool) -> Void
    ) {
        let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        currentRequestId &+= 1
        let reqId = currentRequestId
        debounceWork?.cancel()
        teardownQuery()

        if trimmed.isEmpty {
            let instant = recentFiles(limit: limit) { [weak self] fresh in
                guard self?.currentRequestId == reqId else { return }
                onResults(fresh, true)
            }
            onResults(instant, !instant.isEmpty)
            return
        }

        // Immediate optimistic hits from recent cache (instant feedback + Chinese Pinyin support!)
        let quickHits = FileSearchRanker.rank(
            candidates: cachedRecentFiles,
            query: trimmed,
            frecency: frecency,
            limit: min(12, limit)
        )
        if !quickHits.isEmpty {
            onResults(quickHits, false)
        }

        let work = DispatchWorkItem { [weak self] in
            self?.runSpotlightQuery(query: trimmed, requestId: reqId, quickHits: quickHits, limit: limit, onResults: onResults)
        }
        debounceWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(max(0, debounceMs)), execute: work)
    }

    private func runSpotlightQuery(
        query trimmed: String,
        requestId: UInt64,
        quickHits: [FileSearchResult],
        limit: Int,
        onResults: @escaping (_ results: [FileSearchResult], _ isFinal: Bool) -> Void
    ) {
        guard currentRequestId == requestId else { return }
        teardownQuery()

        let tokens = trimmed
            .split(whereSeparator: { $0.isWhitespace })
            .map { String($0) }
            .filter { !$0.isEmpty }
        guard !tokens.isEmpty else {
            onResults(quickHits, true)
            return
        }

        var tokenPredicates: [NSPredicate] = []
        for token in tokens {
            let escaped = token
                .replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "*", with: "\\*")
                .replacingOccurrences(of: "?", with: "\\?")
            let pattern = "*\(escaped)*"
            let p1 = NSPredicate(format: "kMDItemFSName LIKE[cd] %@", pattern)
            let p2 = NSPredicate(format: "kMDItemDisplayName LIKE[cd] %@", pattern)
            tokenPredicates.append(NSCompoundPredicate(orPredicateWithSubpredicates: [p1, p2]))
        }
        let notApp = NSPredicate(format: "kMDItemContentType != 'com.apple.application-bundle'")
        let predicate = NSCompoundPredicate(andPredicateWithSubpredicates: tokenPredicates + [notApp])

        let mdQuery = NSMetadataQuery()
        mdQuery.predicate = predicate
        var scopes: [Any] = [NSMetadataQueryUserHomeScope]
        let homePath = NSHomeDirectory()
        for extra in extraScopes {
            let p = extra.standardizedFileURL.path
            if !p.hasPrefix(homePath + "/") && p != homePath && FileManager.default.fileExists(atPath: p) {
                scopes.append(p)
            }
        }
        mdQuery.searchScopes = scopes
        mdQuery.sortDescriptors = [
            NSSortDescriptor(key: kMDItemLastUsedDate as String, ascending: false),
            NSSortDescriptor(key: kMDItemContentModificationDate as String, ascending: false),
        ]
        mdQuery.notificationBatchingInterval = 0.12

        let finishObs = NotificationCenter.default.addObserver(
            forName: .NSMetadataQueryDidFinishGathering,
            object: mdQuery,
            queue: .main
        ) { [weak self] _ in
            guard let self, self.currentRequestId == requestId else { return }
            mdQuery.disableUpdates()
            let extracted = self.extractResults(from: mdQuery, maxInspect: 260)
            mdQuery.stop()
            let ranked = FileSearchRanker.rank(
                candidates: extracted + quickHits,
                query: trimmed,
                frecency: self.frecency,
                limit: limit
            )
            onResults(ranked, true)
        }

        let progressObs = NotificationCenter.default.addObserver(
            forName: .NSMetadataQueryGatheringProgress,
            object: mdQuery,
            queue: .main
        ) { [weak self] _ in
            guard let self, self.currentRequestId == requestId else { return }
            let extracted = self.extractResults(from: mdQuery, maxInspect: 120)
            guard !extracted.isEmpty else { return }
            let ranked = FileSearchRanker.rank(
                candidates: extracted + quickHits,
                query: trimmed,
                frecency: self.frecency,
                limit: limit
            )
            onResults(ranked, false)
        }

        activeQuery = mdQuery
        observers = [finishObs, progressObs]
        mdQuery.start()
    }

    private func extractResults(from mdQuery: NSMetadataQuery, maxInspect: Int) -> [FileSearchResult] {
        let count = min(mdQuery.resultCount, maxInspect)
        var out: [FileSearchResult] = []
        out.reserveCapacity(count)

        for i in 0..<count {
            guard let item = mdQuery.result(at: i) as? NSMetadataItem,
                  let path = item.value(forAttribute: kMDItemPath as String) as? String,
                  !path.isEmpty else {
                continue
            }
            let contentType = item.value(forAttribute: kMDItemContentType as String) as? String ?? ""
            let isDir = contentType == "public.folder"
            let size = (item.value(forAttribute: kMDItemFSSize as String) as? NSNumber)?.int64Value ?? 0
            let modDate = item.value(forAttribute: kMDItemContentModificationDate as String) as? Date
            let usedDate = item.value(forAttribute: kMDItemLastUsedDate as String) as? Date
            let fsName = item.value(forAttribute: kMDItemFSName as String) as? String

            out.append(FileSearchResult(
                path: path,
                name: fsName,
                isDirectory: isDir,
                fileSize: size,
                modifiedAt: modDate,
                lastUsedAt: usedDate,
                contentType: contentType
            ))
        }
        return out
    }

    private func teardownQuery() {
        for obs in observers {
            NotificationCenter.default.removeObserver(obs)
        }
        observers.removeAll()
        if let q = activeQuery {
            q.stop()
            activeQuery = nil
        }
    }
}
