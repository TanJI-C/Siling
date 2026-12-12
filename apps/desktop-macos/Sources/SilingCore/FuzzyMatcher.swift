import CoreFoundation
import Foundation

/// Pinyin + fuzzy text matching utilities used by AppSearchIndex, FileSearchEngine, and ClipboardHistoryStore.
public enum FuzzyMatcher {
    /// Extracts full lowercase pinyin (no spaces/tones) and pinyin initials for strings containing CJK characters.
    /// For pure ASCII strings, returns empty strings to avoid redundant work.
    public static func pinyinForms(for text: String) -> (full: String, initials: String) {
        guard containsCJK(text) else { return ("", "") }
        let mutable = NSMutableString(string: text) as CFMutableString
        guard CFStringTransform(mutable, nil, kCFStringTransformToLatin, false) else {
            return ("", "")
        }
        CFStringTransform(mutable, nil, kCFStringTransformStripDiacritics, false)
        let latin = (mutable as String).lowercased()

        var full = ""
        var initials = ""
        full.reserveCapacity(latin.count)
        initials.reserveCapacity(text.count)

        var inWord = false
        for scalar in latin.unicodeScalars {
            if CharacterSet.alphanumerics.contains(scalar) {
                full.unicodeScalars.append(scalar)
                if !inWord {
                    initials.unicodeScalars.append(scalar)
                    inWord = true
                }
            } else {
                inWord = false
            }
        }
        return (full, initials)
    }

    public static func containsCJK(_ text: String) -> Bool {
        for scalar in text.unicodeScalars {
            let v = scalar.value
            if (0x4E00...0x9FFF).contains(v) || (0x3400...0x4DBF).contains(v) || (0xF900...0xFAFF).contains(v) {
                return true
            }
        }
        return false
    }

    /// Scores a query against a primary label plus optional secondary candidates (e.g., English name,
    /// pinyin full/initials, subtitle/path). Returns `nil` when not matched.
    /// Supports space-separated multi-token queries where EVERY token must match at least one candidate.
    public static func score(query rawQuery: String, primary: String, secondary: [String] = []) -> Double? {
        let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return 0 }

        let tokens = trimmed
            .split(whereSeparator: { $0.isWhitespace })
            .map { String($0).lowercased() }
            .filter { !$0.isEmpty }
        guard !tokens.isEmpty else { return 0 }

        var total: Double = 0
        for token in tokens {
            var bestTokenScore: Double? = scoreSingleToken(token, in: primary, weight: 1.0)
            for (idx, alt) in secondary.enumerated() where !alt.isEmpty {
                let weight = idx == 0 ? 0.92 : (idx == 1 ? 0.86 : 0.78)
                if let s = scoreSingleToken(token, in: alt, weight: weight) {
                    if bestTokenScore == nil || s > bestTokenScore! {
                        bestTokenScore = s
                    }
                }
            }
            guard let matched = bestTokenScore else {
                return nil
            }
            total += matched
        }

        // Slight bonus when full query matches the primary label directly
        let fullLower = trimmed.lowercased()
        if primary.lowercased() == fullLower {
            total += 40
        } else if primary.lowercased().hasPrefix(fullLower) {
            total += 18
        }
        return total / Double(tokens.count)
    }

    /// Scores a single lowercase token against a target string. Returns `nil` if no match.
    public static func scoreSingleToken(_ token: String, in target: String, weight: Double = 1.0) -> Double? {
        guard !token.isEmpty, !target.isEmpty else { return nil }
        let lowerTarget = target.lowercased()

        // 1. Exact match
        if lowerTarget == token {
            return 140.0 * weight
        }

        // 2. Prefix match
        if lowerTarget.hasPrefix(token) {
            let ratio = Double(token.count) / Double(max(1, lowerTarget.count))
            return (110.0 + ratio * 20.0) * weight
        }

        // 3. Contiguous substring match (with word boundary boost)
        if let range = lowerTarget.range(of: token) {
            let offset = lowerTarget.distance(from: lowerTarget.startIndex, to: range.lowerBound)
            let isBoundary: Bool
            if offset == 0 {
                isBoundary = true
            } else {
                let prevIdx = target.index(target.startIndex, offsetBy: offset - 1)
                let curIdx = target.index(target.startIndex, offsetBy: offset)
                isBoundary = isWordBoundary(prev: target[prevIdx], curr: target[curIdx])
            }
            let base: Double = isBoundary ? 94.0 : 76.0
            let positionPenalty = min(22.0, Double(offset) * 0.8)
            let coverageBonus = Double(token.count) / Double(max(1, lowerTarget.count)) * 12.0
            return max(12.0, base - positionPenalty + coverageBonus) * weight
        }

        // 4. Ordered fuzzy subsequence match (rewards camelCase / separator boundaries & consecutive runs)
        let queryChars = Array(token)
        let targetChars = Array(target)
        let lowerChars = Array(lowerTarget)
        guard queryChars.count <= lowerChars.count else { return nil }

        var qIdx = 0
        var score: Double = 0
        var lastMatchPos = -1
        var consecutive = 0
        var boundaryHits = 0

        for tIdx in 0..<lowerChars.count {
            if lowerChars[tIdx] == queryChars[qIdx] {
                let isBoundary = tIdx == 0 || isWordBoundary(prev: targetChars[tIdx - 1], curr: targetChars[tIdx])
                if isBoundary {
                    score += 14.0
                    boundaryHits += 1
                } else {
                    score += 5.0
                }
                if lastMatchPos >= 0 {
                    let gap = tIdx - lastMatchPos - 1
                    if gap == 0 {
                        consecutive += 1
                        score += min(16.0, Double(consecutive) * 5.0)
                    } else {
                        consecutive = 0
                        score -= min(10.0, Double(gap) * 0.9)
                    }
                } else {
                    score -= min(12.0, Double(tIdx) * 0.6)
                }
                lastMatchPos = tIdx
                qIdx += 1
                if qIdx == queryChars.count {
                    break
                }
            }
        }

        guard qIdx == queryChars.count else { return nil }

        // Require reasonable compactness for longer queries so random scattered letters in huge strings don't pollute
        let span = lastMatchPos + 1
        let compactness = Double(queryChars.count) / Double(max(1, span))
        if queryChars.count >= 3 && boundaryHits == 0 && compactness < 0.25 {
            return nil
        }

        let normalized = 30.0 + score / Double(queryChars.count) * 2.4 + compactness * 14.0
        return max(5.0, min(88.0, normalized)) * weight
    }

    private static func isWordBoundary(prev: Character, curr: Character) -> Bool {
        if prev == " " || prev == "-" || prev == "_" || prev == "." || prev == "/" || prev == "\\" || prev == "(" || prev == "[" {
            return true
        }
        if prev.isLowercase && curr.isUppercase {
            return true
        }
        if !prev.isNumber && curr.isNumber {
            return true
        }
        return false
    }
}

/// Persists frequency + recency ("frecency") usage scores for launcher items so frequently
/// opened apps and files naturally rise to the top with smooth exponential time decay.
public final class FrecencyStore: @unchecked Sendable {
    public struct Entry: Codable, Equatable, Sendable {
        public var count: Int
        public var lastUsedAt: Double // Unix timestamp (seconds)

        public init(count: Int, lastUsedAt: Double) {
            self.count = count
            self.lastUsedAt = lastUsedAt
        }
    }

    private struct DiskEnvelope: Codable {
        var version: Int = 1
        var entries: [String: Entry]
    }

    private let fileURL: URL?
    private let halfLifeSeconds: TimeInterval
    private let maxEntries: Int
    private let lock = NSLock()
    private var entries: [String: Entry] = [:]

    public init(
        fileURL: URL? = nil,
        halfLifeDays: Double = 14.0,
        maxEntries: Int = 1200
    ) {
        self.fileURL = fileURL
        self.halfLifeSeconds = max(3600, halfLifeDays * 86_400)
        self.maxEntries = max(100, maxEntries)
        loadFromDisk()
    }

    public func recordUse(key: String, at now: Date = Date()) {
        let clean = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        lock.lock()
        let prev = entries[clean]
        entries[clean] = Entry(count: (prev?.count ?? 0) + 1, lastUsedAt: now.timeIntervalSince1970)
        if entries.count > maxEntries {
            pruneLocked(now: now)
        }
        let snapshot = entries
        lock.unlock()
        saveToDisk(snapshot)
    }

    /// Returns a smooth bonus in `[0, ~55]` combining launch count and exponential recency decay.
    public func score(for key: String, at now: Date = Date()) -> Double {
        lock.lock()
        let entry = entries[key]
        lock.unlock()
        guard let entry else { return 0 }
        let age = max(0, now.timeIntervalSince1970 - entry.lastUsedAt)
        let decay = pow(0.5, age / halfLifeSeconds)
        let freqBoost = log2(Double(entry.count) + 1.0) * 14.0
        let recencyBoost = decay * 18.0
        return freqBoost * (0.45 + 0.55 * decay) + recencyBoost
    }

    public func allEntries() -> [String: Entry] {
        lock.lock()
        defer { lock.unlock() }
        return entries
    }

    private func pruneLocked(now: Date) {
        let sorted = entries.sorted { lhs, rhs in
            let lAge = max(0, now.timeIntervalSince1970 - lhs.value.lastUsedAt)
            let rAge = max(0, now.timeIntervalSince1970 - rhs.value.lastUsedAt)
            let lScore = Double(lhs.value.count) * pow(0.5, lAge / halfLifeSeconds)
            let rScore = Double(rhs.value.count) * pow(0.5, rAge / halfLifeSeconds)
            return lScore > rScore
        }
        entries = Dictionary(uniqueKeysWithValues: sorted.prefix(maxEntries).map { ($0.key, $0.value) })
    }

    private func loadFromDisk() {
        guard let fileURL,
              let data = try? Data(contentsOf: fileURL),
              let envelope = try? JSONDecoder().decode(DiskEnvelope.self, from: data) else {
            return
        }
        lock.lock()
        entries = envelope.entries
        lock.unlock()
    }

    private func saveToDisk(_ snapshot: [String: Entry]) {
        guard let fileURL else { return }
        do {
            let dir = fileURL.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            let data = try encoder.encode(DiskEnvelope(entries: snapshot))
            try data.write(to: fileURL, options: .atomic)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
        } catch {
            // Best-effort persistence; never crash launcher
        }
    }
}
