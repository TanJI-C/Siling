import AppKit
import Foundation

/// A resolved local file or code/text line-range reference dropped onto the floating dock.
public struct DroppedFileRef: Codable, Equatable, Sendable {
    public var path: String
    public var lineStart: Int?
    public var lineEnd: Int?
    public var rawRef: String
    public var displayName: String

    public init(
        path: String,
        lineStart: Int? = nil,
        lineEnd: Int? = nil,
        rawRef: String = "",
        displayName: String? = nil
    ) {
        self.path = path
        self.lineStart = lineStart
        self.lineEnd = lineEnd
        self.rawRef = rawRef
        let base = URL(fileURLWithPath: path).lastPathComponent
        self.displayName = displayName ?? (base.isEmpty ? path : base)
    }

    public var lineRangeLabel: String? {
        guard let start = lineStart, start > 0 else { return nil }
        if let end = lineEnd, end > start {
            return "L\(start)-L\(end)"
        }
        return "L\(start)"
    }

    public var shortLabel: String {
        if let range = lineRangeLabel {
            return "\(displayName) (\(range))"
        }
        return displayName
    }
}

public enum DockDropContent: Equatable, Sendable {
    case files([DroppedFileRef])
    case missingFiles([String])
    case text(html: String, text: String, url: String)
    case empty

    public var isEmpty: Bool {
        if case .empty = self { return true }
        return false
    }
}

/// Pure, deterministic parser for macOS drag-and-drop pasteboards on the floating dock.
/// Recognizes OS file drops, Antigravity `@[/path/file:L72-L86]` references,
/// Markdown `[label](file:///...#L72-L86)` links, `file://` & IDE URLs (`antigravity://`,
/// `vscode://`, `cursor://`, `windsurf://`, `zed://`), raw local POSIX / `~` paths,
/// and falls back cleanly to ordinary text/HTML/web URL drops.
public enum DockDropParser {
    private static let ideSchemes: Set<String> = [
        "vscode", "vscode-insiders", "cursor", "antigravity", "windsurf", "zed",
    ]

    public static let acceptedPasteboardTypes: [NSPasteboard.PasteboardType] = [
        .fileURL,
        .URL,
        .html,
        .string,
        NSPasteboard.PasteboardType("NSFilenamesPboardType"),
    ]

    public static func parse(
        pasteboard: NSPasteboard,
        homeDirectory: String = NSHomeDirectory(),
        fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
    ) -> DockDropContent {
        var fileURLs: [URL] = []
        if let urls = pasteboard.readObjects(
            forClasses: [NSURL.self],
            options: [.urlReadingFileURLsOnly: true]
        ) as? [URL] {
            fileURLs.append(contentsOf: urls)
        }

        // Also inspect individual pasteboard items for file URLs (covers multi-item drags & Electron apps)
        for item in pasteboard.pasteboardItems ?? [] {
            if let str = item.string(forType: .fileURL),
               let u = URL(string: str),
               u.isFileURL {
                fileURLs.append(u)
            }
        }

        if let filenames = pasteboard.propertyList(
            forType: NSPasteboard.PasteboardType("NSFilenamesPboardType")
        ) as? [String] {
            for name in filenames where !name.isEmpty {
                fileURLs.append(URL(fileURLWithPath: name))
            }
        }

        let urlString: String?
        if let str = pasteboard.string(forType: .URL), !str.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            urlString = str
        } else if let urls = pasteboard.readObjects(forClasses: [NSURL.self], options: nil) as? [URL],
                  let first = urls.first {
            urlString = first.absoluteString
        } else {
            urlString = nil
        }

        let rich = ClipboardSnapshot.readRichContent(from: pasteboard)
        return parse(
            fileURLs: fileURLs,
            urlString: urlString,
            html: rich.html,
            text: rich.text,
            homeDirectory: homeDirectory,
            fileExists: fileExists
        )
    }

    public static func parse(
        fileURLs: [URL],
        urlString: String? = nil,
        html: String? = nil,
        text: String? = nil,
        homeDirectory: String = NSHomeDirectory(),
        fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
    ) -> DockDropContent {
        let trimmedText = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedHTML = (html ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedURL = (urlString ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        // Extract any structured file refs from text / URL / HTML first so line ranges survive
        // even when the source app also places a bare `public.file-url` on the pasteboard.
        let textExtraction = extractRefsFromTextBlock(trimmedText, homeDirectory: homeDirectory)
        var extraParsedRefs: [DroppedFileRef] = textExtraction.refs
        if let urlRef = parseSingleCandidate(trimmedURL, homeDirectory: homeDirectory) {
            extraParsedRefs.append(urlRef)
        }
        for href in extractLinkHrefs(fromHTML: trimmedHTML) {
            if let ref = parseSingleCandidate(href, homeDirectory: homeDirectory) {
                extraParsedRefs.append(ref)
            }
        }

        var lineRangeByPath: [String: (start: Int, end: Int?, rawRef: String)] = [:]
        for ref in extraParsedRefs {
            if let start = ref.lineStart, lineRangeByPath[ref.path] == nil {
                lineRangeByPath[ref.path] = (start, ref.lineEnd, ref.rawRef)
            }
        }

        // 1. OS file URL drops (Finder, Desktop, Mail, Chrome downloads, IDE explorer)
        if !fileURLs.isEmpty {
            var resolved: [DroppedFileRef] = []
            var missing: [String] = []
            var seen = Set<String>()
            for url in fileURLs {
                let path = normalizeLocalPath(url.path, homeDirectory: homeDirectory)
                guard !path.isEmpty else { continue }
                let fragmentRange = parseLineRange(fromFragment: url.fragment)
                let merged = lineRangeByPath[path]
                let start = fragmentRange?.start ?? merged?.start
                let end = fragmentRange?.end ?? merged?.end
                let raw = merged?.rawRef ?? url.absoluteString
                let key = dedupeKey(path: path, lineStart: start, lineEnd: end)
                guard seen.insert(key).inserted else { continue }
                if fileExists(path) {
                    resolved.append(DroppedFileRef(path: path, lineStart: start, lineEnd: end, rawRef: raw))
                } else {
                    missing.append(path)
                }
            }
            if !resolved.isEmpty {
                return .files(resolved)
            }
            if !missing.isEmpty {
                return .missingFiles(missing)
            }
        }

        // 2. Pure local path / Antigravity `@[...]` / Markdown `file://` / IDE URL drops
        let candidateRefs: [DroppedFileRef]
        if textExtraction.isPureReferenceBlock && !textExtraction.refs.isEmpty {
            candidateRefs = textExtraction.refs
        } else if trimmedText.isEmpty, !extraParsedRefs.isEmpty {
            candidateRefs = extraParsedRefs
        } else if !trimmedURL.isEmpty, let urlRef = parseSingleCandidate(trimmedURL, homeDirectory: homeDirectory) {
            // Dragged link from an IDE/browser where text is just the display label (e.g. filename)
            let isLikelyFilenameLabel = !trimmedText.contains("\n") && trimmedText.count <= 180
            if trimmedText.isEmpty || isLikelyFilenameLabel {
                candidateRefs = [urlRef]
            } else {
                candidateRefs = []
            }
        } else if !extraParsedRefs.isEmpty, !trimmedText.contains("\n"), trimmedText.count <= 180 {
            // Dragged HTML `<a href="file:///...#L72-L86">filename</a>` link chip from an Electron/WebView IDE
            candidateRefs = extraParsedRefs
        } else {
            candidateRefs = []
        }

        if !candidateRefs.isEmpty {
            var resolved: [DroppedFileRef] = []
            var missing: [String] = []
            var seen = Set<String>()
            for ref in candidateRefs {
                let key = dedupeKey(path: ref.path, lineStart: ref.lineStart, lineEnd: ref.lineEnd)
                guard seen.insert(key).inserted else { continue }
                if fileExists(ref.path) {
                    resolved.append(ref)
                } else {
                    missing.append(ref.path)
                }
            }
            if !resolved.isEmpty {
                return .files(resolved)
            }
            // Only report missingFiles when the dropped string was explicitly a structured local reference
            // (`@[...]`, `file://`, IDE scheme, or raw local path).
            if !missing.isEmpty {
                return .missingFiles(missing)
            }
        }

        // 3. Fallback: ordinary web URL / HTML / plain text drop
        let effectiveURL: String
        if !trimmedURL.isEmpty, isWebURL(trimmedURL) {
            effectiveURL = trimmedURL
        } else if isWebURL(trimmedText) && !trimmedText.contains("\n") {
            effectiveURL = trimmedText
        } else {
            effectiveURL = ""
        }

        let effectiveText = !trimmedText.isEmpty ? trimmedText : effectiveURL
        if !trimmedHTML.isEmpty || !effectiveText.isEmpty {
            return .text(html: trimmedHTML, text: effectiveText, url: effectiveURL)
        }
        return .empty
    }

    public static func previewSummary(for content: DockDropContent) -> String {
        switch content {
        case .files(let refs):
            guard let first = refs.first else { return "" }
            if refs.count == 1 {
                return "松手剪藏：\(first.shortLabel)"
            }
            return "松手剪藏 \(refs.count) 份文档：\(first.displayName) 等"
        case .missingFiles(let paths):
            let name = URL(fileURLWithPath: paths.first ?? "").lastPathComponent
            return "未找到本地文件：\(name.isEmpty ? "路径无效" : name)"
        case .text(_, let text, let url):
            if !url.isEmpty, let host = URL(string: url)?.host, !host.isEmpty {
                return "松手剪藏链接：\(host)"
            }
            let oneLine = text
                .replacingOccurrences(of: "\r", with: " ")
                .replacingOccurrences(of: "\n", with: " ")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if oneLine.isEmpty {
                return "松手剪藏内容"
            }
            let snippet = oneLine.count > 26 ? String(oneLine.prefix(25)) + "…" : oneLine
            return "松手剪藏片段：\(snippet)"
        case .empty:
            return ""
        }
    }

    // MARK: - Internal Parsing Helpers

    private static func dedupeKey(path: String, lineStart: Int?, lineEnd: Int?) -> String {
        "\(path)#\(lineStart.map(String.init) ?? "")-\(lineEnd.map(String.init) ?? "")"
    }

    private static func isWebURL(_ str: String) -> Bool {
        let lower = str.lowercased()
        return lower.hasPrefix("http://") || lower.hasPrefix("https://")
    }

    private static func extractRefsFromTextBlock(
        _ rawText: String,
        homeDirectory: String
    ) -> (refs: [DroppedFileRef], isPureReferenceBlock: Bool) {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return ([], false) }

        // First try matching explicit tokens across the whole string (`@[...]` or `[label](...)`)
        // to detect blocks made purely of one or more structured references.
        if let tokenRefs = matchStructuredReferenceTokens(trimmed, homeDirectory: homeDirectory) {
            return (tokenRefs, true)
        }

        // Otherwise split by newlines and check if every non-empty line is a single local reference.
        let lines = trimmed
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !lines.isEmpty else { return ([], false) }

        var parsed: [DroppedFileRef] = []
        for line in lines {
            if let ref = parseSingleCandidate(line, homeDirectory: homeDirectory) {
                parsed.append(ref)
            } else {
                return ([], false)
            }
        }
        return (parsed, !parsed.isEmpty)
    }

    private static func matchStructuredReferenceTokens(
        _ text: String,
        homeDirectory: String
    ) -> [DroppedFileRef]? {
        // Matches Antigravity `@[...]` or Markdown `[label](url)` tokens
        let pattern = #"@\[[^\]\r\n]+\]|\[[^\]\r\n]*\]\([^)\r\n]+\)"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        let nsText = text as NSString
        let matches = regex.matches(in: text, range: NSRange(location: 0, length: nsText.length))
        guard !matches.isEmpty else { return nil }

        // Verify everything outside matched tokens is purely separator punctuation/whitespace/backticks
        var cursor = 0
        var refs: [DroppedFileRef] = []
        let allowedSeparators = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ",;、`'\"()（）"))
        for match in matches {
            if match.range.location > cursor {
                let gap = nsText.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
                if gap.unicodeScalars.contains(where: { !allowedSeparators.contains($0) }) {
                    return nil
                }
            }
            let token = nsText.substring(with: match.range)
            guard let ref = parseSingleCandidate(token, homeDirectory: homeDirectory) else {
                return nil
            }
            refs.append(ref)
            cursor = match.range.location + match.range.length
        }
        if cursor < nsText.length {
            let tail = nsText.substring(with: NSRange(location: cursor, length: nsText.length - cursor))
            if tail.unicodeScalars.contains(where: { !allowedSeparators.contains($0) }) {
                return nil
            }
        }
        return refs.isEmpty ? nil : refs
    }

    public static func parseSingleCandidate(
        _ rawInput: String,
        homeDirectory: String = NSHomeDirectory()
    ) -> DroppedFileRef? {
        let original = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !original.isEmpty else { return nil }

        var inner = stripWrappingDelimiters(original)

        // 1. Antigravity `@[...]` format: `@[/abs/path/file.swift:L72-L86]`
        if inner.hasPrefix("@[") && inner.hasSuffix("]") {
            let body = String(inner.dropFirst(2).dropLast(1)).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !body.isEmpty else { return nil }
            inner = body
        }

        // 2. Markdown link `[label](target)`
        if inner.hasPrefix("["),
           let closeBracket = inner.firstIndex(of: "]"),
           inner.index(after: closeBracket) < inner.endIndex,
           inner[inner.index(after: closeBracket)] == "(",
           inner.hasSuffix(")") {
            let targetStart = inner.index(closeBracket, offsetBy: 2)
            let targetEnd = inner.index(before: inner.endIndex)
            var target = String(inner[targetStart..<targetEnd]).trimmingCharacters(in: .whitespacesAndNewlines)
            if target.hasPrefix("<") && target.hasSuffix(">") {
                target = String(target.dropFirst().dropLast())
            }
            guard !target.isEmpty else { return nil }
            inner = target
        }

        // 3. `file://` or IDE URI schemes (`antigravity://file/...`, `vscode://file/...`, etc.)
        if let schemeColon = inner.range(of: "://") {
            let scheme = String(inner[..<schemeColon.lowerBound]).lowercased()
            if scheme == "file" {
                return parseFileURLString(inner, rawRef: original, homeDirectory: homeDirectory)
            }
            if ideSchemes.contains(scheme) {
                return parseIDESchemeURLString(inner, rawRef: original, homeDirectory: homeDirectory)
            }
            return nil
        }

        // 4. Raw POSIX path (`/Users/...`, `~/...`) with optional `#L72-L86`, `:L72-L86`, `:72-86`, `:72:5`
        return parsePathWithOptionalRange(inner, rawRef: original, homeDirectory: homeDirectory)
    }

    private static func stripWrappingDelimiters(_ input: String) -> String {
        var s = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let pairs: [(Character, Character)] = [
            ("`", "`"),
            ("\"", "\""),
            ("'", "'"),
            ("<", ">"),
        ]
        var changed = true
        while changed && s.count >= 2 {
            changed = false
            for (open, close) in pairs {
                if s.first == open && s.last == close {
                    s = String(s.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
                    changed = true
                    break
                }
            }
        }
        return s
    }

    private static func parseFileURLString(
        _ str: String,
        rawRef: String,
        homeDirectory: String
    ) -> DroppedFileRef? {
        // Split optional `#fragment` before percent-decoding path
        let hashParts = str.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
        let withoutHash = String(hashParts[0])
        let fragment = hashParts.count > 1 ? String(hashParts[1]) : nil

        // Strip `file://localhost` or `file://`
        let body: String
        if withoutHash.lowercased().hasPrefix("file://localhost/") {
            body = "/" + String(withoutHash.dropFirst("file://localhost/".count))
        } else if withoutHash.lowercased().hasPrefix("file://") {
            body = String(withoutHash.dropFirst("file://".count))
        } else {
            return nil
        }

        let decoded = body.removingPercentEncoding ?? body
        if let fragRange = parseLineRange(fromFragment: fragment) {
            let cleanPath = normalizeLocalPath(decoded, homeDirectory: homeDirectory)
            guard cleanPath.hasPrefix("/") else { return nil }
            return DroppedFileRef(
                path: cleanPath,
                lineStart: fragRange.start,
                lineEnd: fragRange.end,
                rawRef: rawRef
            )
        }
        return parsePathWithOptionalRange(decoded, rawRef: rawRef, homeDirectory: homeDirectory)
    }

    private static func parseIDESchemeURLString(
        _ str: String,
        rawRef: String,
        homeDirectory: String
    ) -> DroppedFileRef? {
        let hashParts = str.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
        let withoutHash = String(hashParts[0])
        let fragment = hashParts.count > 1 ? String(hashParts[1]) : nil

        guard let schemeEnd = withoutHash.range(of: "://") else { return nil }
        var rest = String(withoutHash[schemeEnd.upperBound...])
        if rest.lowercased().hasPrefix("file/") {
            rest = "/" + String(rest.dropFirst("file/".count))
        } else if rest.lowercased().hasPrefix("file") {
            rest = String(rest.dropFirst("file".count))
        }
        // Strip optional query string
        if let qIdx = rest.firstIndex(of: "?") {
            rest = String(rest[..<qIdx])
        }
        let decoded = rest.removingPercentEncoding ?? rest
        if let fragRange = parseLineRange(fromFragment: fragment) {
            let cleanPath = normalizeLocalPath(decoded, homeDirectory: homeDirectory)
            guard cleanPath.hasPrefix("/") else { return nil }
            return DroppedFileRef(
                path: cleanPath,
                lineStart: fragRange.start,
                lineEnd: fragRange.end,
                rawRef: rawRef
            )
        }
        return parsePathWithOptionalRange(decoded, rawRef: rawRef, homeDirectory: homeDirectory)
    }

    private static func parsePathWithOptionalRange(
        _ rawPath: String,
        rawRef: String,
        homeDirectory: String
    ) -> DroppedFileRef? {
        var candidate = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !candidate.isEmpty else { return nil }

        // Unescape shell-escaped spaces/chars like `/Users/foo/My\ File.pdf`
        candidate = unescapeShellPath(candidate)

        var lineStart: Int?
        var lineEnd: Int?

        // Split `#L72-L86` / `#L72` / `#72-86`
        if let hashIdx = candidate.lastIndex(of: "#") {
            let frag = String(candidate[candidate.index(after: hashIdx)...])
            if let range = parseLineRange(fromFragment: frag) {
                lineStart = range.start
                lineEnd = range.end
                candidate = String(candidate[..<hashIdx])
            }
        }

        // Split trailing `:L72-L86`, `:L72`, `:72-86`, `:72:1-86:20`, `:72:1`, `:72`
        if lineStart == nil, let suffix = extractTrailingColonLineRange(candidate) {
            candidate = suffix.path
            lineStart = suffix.start
            lineEnd = suffix.end
        }

        let normalized = normalizeLocalPath(candidate, homeDirectory: homeDirectory)
        guard normalized.hasPrefix("/"), normalized.count > 1 else { return nil }
        return DroppedFileRef(
            path: normalized,
            lineStart: lineStart,
            lineEnd: lineEnd,
            rawRef: rawRef
        )
    }

    private static func extractTrailingColonLineRange(_ input: String) -> (path: String, start: Int, end: Int?)? {
        // Matches `:L72-L86`, `:L72-86`, `:L72`, `:72-86`, `:72:1-86:20`, `:72:1`, `:72`
        let pattern = #"^(.*):[Ll]?(\d+)(?::\d+)?(?:-[Ll]?(\d+)(?::\d+)?)?$"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        let ns = input as NSString
        guard let match = regex.firstMatch(in: input, range: NSRange(location: 0, length: ns.length)),
              match.numberOfRanges >= 3 else {
            return nil
        }
        let pathPart = ns.substring(with: match.range(at: 1))
        guard !pathPart.isEmpty else { return nil }
        guard let s = Int(ns.substring(with: match.range(at: 2))), s > 0 else { return nil }
        var e: Int?
        if match.range(at: 3).location != NSNotFound,
           let parsedEnd = Int(ns.substring(with: match.range(at: 3))),
           parsedEnd >= s {
            e = parsedEnd
        }
        return (pathPart, s, e)
    }

    private static func parseLineRange(fromFragment fragment: String?) -> (start: Int, end: Int?)? {
        guard let raw = fragment?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let pattern = #"^[Ll]?(\d+)(?:-[Ll]?(\d+))?$"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        let ns = raw as NSString
        guard let match = regex.firstMatch(in: raw, range: NSRange(location: 0, length: ns.length)),
              match.numberOfRanges >= 2,
              let s = Int(ns.substring(with: match.range(at: 1))),
              s > 0 else {
            return nil
        }
        var e: Int?
        if match.range(at: 2).location != NSNotFound,
           let parsedEnd = Int(ns.substring(with: match.range(at: 2))),
           parsedEnd >= s {
            e = parsedEnd
        }
        return (s, e)
    }

    private static func unescapeShellPath(_ input: String) -> String {
        guard input.contains("\\") else { return input }
        var result = ""
        result.reserveCapacity(input.count)
        var i = input.startIndex
        while i < input.endIndex {
            let ch = input[i]
            if ch == "\\", input.index(after: i) < input.endIndex {
                let nextIdx = input.index(after: i)
                let nextCh = input[nextIdx]
                if " ()[]'\"&;#@,".contains(nextCh) {
                    result.append(nextCh)
                    i = input.index(after: nextIdx)
                    continue
                }
            }
            result.append(ch)
            i = input.index(after: i)
        }
        return result
    }

    private static func normalizeLocalPath(_ path: String, homeDirectory: String) -> String {
        var s = path.trimmingCharacters(in: .whitespacesAndNewlines)
        if s == "~" {
            s = homeDirectory
        } else if s.hasPrefix("~/") {
            let base = homeDirectory.hasSuffix("/") ? String(homeDirectory.dropLast()) : homeDirectory
            s = base + String(s.dropFirst())
        }
        guard s.hasPrefix("/") else { return "" }
        return URL(fileURLWithPath: s).standardizedFileURL.path
    }

    private static func extractLinkHrefs(fromHTML html: String) -> [String] {
        guard !html.isEmpty else { return [] }
        let pattern = #"href\s*=\s*(?:"([^"]+)"|'([^']+)')"#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else {
            return []
        }
        let ns = html as NSString
        return regex.matches(in: html, range: NSRange(location: 0, length: ns.length)).compactMap { m in
            let r1 = m.range(at: 1)
            if r1.location != NSNotFound { return ns.substring(with: r1) }
            let r2 = m.range(at: 2)
            if r2.location != NSNotFound { return ns.substring(with: r2) }
            return nil
        }
    }
}
