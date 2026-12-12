import AppKit
import Foundation

public struct CapturedClipPayload: Codable, Equatable, Sendable {
    public var html: String
    public var text: String
    public var appName: String
    public var bundleId: String
    public var windowTitle: String
    public var url: String
    public var capturedAt: String
    public var fileRefs: [DroppedFileRef]?

    public init(
        html: String = "",
        text: String = "",
        appName: String = "",
        bundleId: String = "",
        windowTitle: String = "",
        url: String = "",
        capturedAt: String = ISO8601DateFormatter().string(from: Date()),
        fileRefs: [DroppedFileRef]? = nil
    ) {
        self.html = html
        self.text = text
        self.appName = appName
        self.bundleId = bundleId
        self.windowTitle = windowTitle
        self.url = url
        self.capturedAt = capturedAt
        self.fileRefs = fileRefs
    }

    private enum CodingKeys: String, CodingKey {
        case html, text, appName, bundleId, windowTitle, url, capturedAt, fileRefs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.html = try c.decodeIfPresent(String.self, forKey: .html) ?? ""
        self.text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        self.appName = try c.decodeIfPresent(String.self, forKey: .appName) ?? ""
        self.bundleId = try c.decodeIfPresent(String.self, forKey: .bundleId) ?? ""
        self.windowTitle = try c.decodeIfPresent(String.self, forKey: .windowTitle) ?? ""
        self.url = try c.decodeIfPresent(String.self, forKey: .url) ?? ""
        self.capturedAt = try c.decodeIfPresent(String.self, forKey: .capturedAt) ?? ISO8601DateFormatter().string(from: Date())
        self.fileRefs = try c.decodeIfPresent([DroppedFileRef].self, forKey: .fileRefs)
    }

    public var isEmpty: Bool {
        let hasFiles = !(fileRefs ?? []).isEmpty
        return !hasFiles &&
            html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

public struct ClipboardSnapshot {
    public let items: [[NSPasteboard.PasteboardType: Data]]

    public static func capture(from pasteboard: NSPasteboard = .general) -> ClipboardSnapshot {
        var captured: [[NSPasteboard.PasteboardType: Data]] = []
        for item in pasteboard.pasteboardItems ?? [] {
            var map: [NSPasteboard.PasteboardType: Data] = [:]
            for type in item.types {
                if let data = item.data(forType: type) {
                    map[type] = data
                }
            }
            if !map.isEmpty {
                captured.append(map)
            }
        }
        return ClipboardSnapshot(items: captured)
    }

    public func restore(to pasteboard: NSPasteboard = .general) {
        pasteboard.clearContents()
        guard !items.isEmpty else { return }
        var restored: [NSPasteboardItem] = []
        for map in items {
            let item = NSPasteboardItem()
            for (type, data) in map {
                item.setData(data, forType: type)
            }
            restored.append(item)
        }
        pasteboard.writeObjects(restored)
    }

    /// Reads both rich HTML (`public.html`) and plain UTF-8 text from the pasteboard.
    public static func readRichContent(from pasteboard: NSPasteboard = .general) -> (html: String, text: String) {
        let htmlType = NSPasteboard.PasteboardType.html
        let htmlString: String
        if let str = pasteboard.string(forType: htmlType) {
            htmlString = str
        } else if let data = pasteboard.data(forType: htmlType),
                  let str = String(data: data, encoding: .utf8) {
            htmlString = str
        } else {
            htmlString = ""
        }

        let plainText = pasteboard.string(forType: .string) ?? ""
        return (htmlString, plainText)
    }
}

/// Coordinates brief suppression of background clipboard history recording during
/// Siling's own synthetic clipboard operations (such as SelectionCapturer's Cmd+C + restore
/// or ClipboardHistoryStore's internal write-back).
public final class ClipboardTransientGuard: @unchecked Sendable {
    public static let shared = ClipboardTransientGuard()
    public static let transientPasteboardType = NSPasteboard.PasteboardType("com.siling.app.transient")

    private let lock = NSLock()
    private var suppressedUntil: Date = .distantPast
    private var activeCount: Int = 0

    private init() {}

    public func beginSuppression() {
        lock.lock()
        activeCount += 1
        lock.unlock()
    }

    public func endSuppression(graceSeconds: TimeInterval = 0.35) {
        lock.lock()
        activeCount = max(0, activeCount - 1)
        let candidate = Date().addingTimeInterval(max(0, graceSeconds))
        if candidate > suppressedUntil {
            suppressedUntil = candidate
        }
        lock.unlock()
    }

    public func suppress(for seconds: TimeInterval) {
        lock.lock()
        let candidate = Date().addingTimeInterval(max(0, seconds))
        if candidate > suppressedUntil {
            suppressedUntil = candidate
        }
        lock.unlock()
    }

    public var isSuppressed: Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeCount > 0 || Date() < suppressedUntil
    }
}

public enum SelectionCapturer {
    private static func conflictingModifiersHeld() -> Bool {
        let flags = CGEventSource.flagsState(.combinedSessionState)
        return !flags.intersection([.maskAlternate, .maskControl, .maskShift]).isEmpty
    }

    private static func waitForModifiersRelease(deadline: Date, completion: @escaping () -> Void) {
        if !conflictingModifiersHeld() || Date() >= deadline {
            completion()
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.015) {
            waitForModifiersRelease(deadline: deadline, completion: completion)
        }
    }

    /// Posts a synthetic Cmd+C via a private CGEventSource so physically held Option/Shift keys
    /// from the global shortcut (e.g. Option+C) do not bleed into the copy shortcut.
    public static func simulateCommandC() {
        let source = CGEventSource(stateID: .privateState)
        let keyCodeC: CGKeyCode = 8 // kVK_ANSI_C
        guard let keyDown = CGEvent(keyboardEventSource: source, virtualKey: keyCodeC, keyDown: true),
              let keyUp = CGEvent(keyboardEventSource: source, virtualKey: keyCodeC, keyDown: false) else {
            return
        }
        keyDown.flags = .maskCommand
        keyUp.flags = .maskCommand
        keyDown.post(tap: .cgSessionEventTap)
        usleep(8_000)
        keyUp.post(tap: .cgSessionEventTap)
    }

    /// Captures the currently selected text/HTML from the frontmost app without clobbering
    /// the user's clipboard. Returns `nil` if nothing changed (no active selection).
    public static func captureCurrentSelection(
        sourceMeta: SourceContext,
        timeoutMs: Int = 550,
        completion: @escaping (CapturedClipPayload?) -> Void
    ) {
        let pasteboard = NSPasteboard.general
        ClipboardTransientGuard.shared.beginSuppression()
        let saved = ClipboardSnapshot.capture(from: pasteboard)
        let beforeCount = pasteboard.changeCount

        // Wait briefly for physical Option/Control/Shift keys (from ⌥C) to be released before posting Cmd+C.
        // When triggered from the floating dock button, no modifier is held and this proceeds after 20ms.
        let modifierDeadline = Date().addingTimeInterval(0.28)
        waitForModifiersRelease(deadline: modifierDeadline) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.02) {
                simulateCommandC()

                let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000.0)
                func poll() {
                    if pasteboard.changeCount != beforeCount {
                        let rich = ClipboardSnapshot.readRichContent(from: pasteboard)
                        let payload = CapturedClipPayload(
                            html: rich.html,
                            text: rich.text,
                            appName: sourceMeta.appName,
                            bundleId: sourceMeta.bundleId,
                            windowTitle: sourceMeta.windowTitle,
                            url: sourceMeta.url
                        )
                        // Restore user's original clipboard shortly after reading
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                            saved.restore(to: pasteboard)
                            ClipboardTransientGuard.shared.endSuppression(graceSeconds: 0.45)
                        }
                        completion(payload.isEmpty ? nil : payload)
                        return
                    }
                    if Date() >= deadline {
                        ClipboardTransientGuard.shared.endSuppression(graceSeconds: 0.25)
                        completion(nil)
                        return
                    }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.015) {
                        poll()
                    }
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.025) {
                    poll()
                }
            }
        }
    }

    /// Directly reads the current clipboard (HTML + plain text) without simulating Cmd+C.
    public static func captureCurrentClipboard(sourceMeta: SourceContext) -> CapturedClipPayload? {
        let rich = ClipboardSnapshot.readRichContent(from: .general)
        let payload = CapturedClipPayload(
            html: rich.html,
            text: rich.text,
            appName: sourceMeta.appName,
            bundleId: sourceMeta.bundleId,
            windowTitle: sourceMeta.windowTitle,
            url: sourceMeta.url
        )
        return payload.isEmpty ? nil : payload
    }

    /// Posts a synthetic Cmd+V via a private CGEventSource after waiting briefly for
    /// conflicting physical modifier keys (Option/Control/Shift) to be released.
    public static func simulateCommandV(completion: (() -> Void)? = nil) {
        let deadline = Date().addingTimeInterval(0.24)
        waitForModifiersRelease(deadline: deadline) {
            let source = CGEventSource(stateID: .privateState)
            let keyCodeV: CGKeyCode = 9 // kVK_ANSI_V
            if let keyDown = CGEvent(keyboardEventSource: source, virtualKey: keyCodeV, keyDown: true),
               let keyUp = CGEvent(keyboardEventSource: source, virtualKey: keyCodeV, keyDown: false) {
                keyDown.flags = .maskCommand
                keyUp.flags = .maskCommand
                keyDown.post(tap: .cgSessionEventTap)
                usleep(8_000)
                keyUp.post(tap: .cgSessionEventTap)
            }
            completion?()
        }
    }
}
