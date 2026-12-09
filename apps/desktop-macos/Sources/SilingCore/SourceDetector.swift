import AppKit
import ApplicationServices
import Foundation

public struct SourceContext: Equatable, Sendable {
    public var appName: String
    public var bundleId: String
    public var windowTitle: String
    public var url: String
    public var pid: pid_t

    public init(
        appName: String = "",
        bundleId: String = "",
        windowTitle: String = "",
        url: String = "",
        pid: pid_t = 0
    ) {
        self.appName = appName
        self.bundleId = bundleId
        self.windowTitle = windowTitle
        self.url = url
        self.pid = pid
    }
}

public enum SourceDetector {
    private static let chromiumBrowsers: [String: String] = [
        "com.google.Chrome": "Google Chrome",
        "com.google.Chrome.canary": "Google Chrome Canary",
        "company.thebrowser.Browser": "Arc",
        "com.microsoft.edgemac": "Microsoft Edge",
        "com.brave.Browser": "Brave Browser",
        "com.vivaldi.Vivaldi": "Vivaldi",
    ]

    private static let safariBundles: Set<String> = [
        "com.apple.Safari",
        "com.apple.SafariTechnologyPreview",
    ]

    public static func captureFrontmost() -> (app: NSRunningApplication?, context: SourceContext) {
        guard let app = NSWorkspace.shared.frontmostApplication else {
            return (nil, SourceContext())
        }
        let appName = app.localizedName ?? ""
        let bundleId = app.bundleIdentifier ?? ""
        let pid = app.processIdentifier
        let title = readFocusedWindowTitle(pid: pid)
        return (
            app,
            SourceContext(
                appName: appName,
                bundleId: bundleId,
                windowTitle: title,
                url: "",
                pid: pid
            )
        )
    }

    public static func readFocusedWindowTitle(pid: pid_t) -> String {
        guard AXIsProcessTrusted(), pid > 0 else { return "" }
        let appElement = AXUIElementCreateApplication(pid)
        var focusedWindow: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &focusedWindow) == .success,
              let windowRef = focusedWindow else {
            return ""
        }
        let windowElement = windowRef as! AXUIElement
        var titleValue: CFTypeRef?
        guard AXUIElementCopyAttributeValue(windowElement, kAXTitleAttribute as CFString, &titleValue) == .success,
              let title = titleValue as? String else {
            return ""
        }
        return title
    }

    /// Best-effort fetch of the active browser tab URL (Chrome/Arc/Edge/Brave/Safari).
    /// Returns empty string silently if the app is not a browser or Automation permission isn't granted.
    public static func fetchBrowserURL(bundleId: String) -> String {
        let scriptSource: String
        if let appName = chromiumBrowsers[bundleId] {
            scriptSource = """
            tell application "\(appName)"
                if (count of windows) > 0 then
                    return URL of active tab of front window
                end if
            end tell
            """
        } else if safariBundles.contains(bundleId) {
            scriptSource = """
            tell application "Safari"
                if (count of windows) > 0 then
                    return URL of current tab of front window
                end if
            end tell
            """
        } else {
            return ""
        }

        guard let script = NSAppleScript(source: scriptSource) else { return "" }
        var errorDict: NSDictionary?
        let result = script.executeAndReturnError(&errorDict)
        if errorDict != nil { return "" }
        return result.stringValue ?? ""
    }

    /// Searches currently running browsers for an existing Library Workspace tab on `127.0.0.1:<port>`
    /// (or `localhost:<port>`) and activates that tab without opening a duplicate tab.
    @discardableResult
    public static func focusExistingWorkspaceTab(port: Int) -> Bool {
        let runningBundleIds = Set(
            NSWorkspace.shared.runningApplications.compactMap { $0.bundleIdentifier }
        )
        let prefix1 = "http://127.0.0.1:\(port)"
        let prefix2 = "http://localhost:\(port)"

        // Check running Chromium-based browsers first
        for (bundleId, appName) in chromiumBrowsers where runningBundleIds.contains(bundleId) {
            let scriptSource = """
            tell application "\(appName)"
                set winIndex to 0
                repeat with w in windows
                    set winIndex to winIndex + 1
                    set tabIndex to 0
                    repeat with t in tabs of w
                        set tabIndex to tabIndex + 1
                        set u to URL of t
                        if u starts with "\(prefix1)" or u starts with "\(prefix2)" then
                            set active tab index of w to tabIndex
                            set index of w to 1
                            activate
                            return "FOUND"
                        end if
                    end repeat
                end repeat
            end tell
            return "NONE"
            """
            if runFocusScript(scriptSource) { return true }
        }

        // Check running Safari
        for bundleId in safariBundles where runningBundleIds.contains(bundleId) {
            let appName = bundleId == "com.apple.SafariTechnologyPreview" ? "Safari Technology Preview" : "Safari"
            let scriptSource = """
            tell application "\(appName)"
                repeat with w in windows
                    repeat with t in tabs of w
                        set u to URL of t
                        if u starts with "\(prefix1)" or u starts with "\(prefix2)" then
                            set current tab of w to t
                            set index of w to 1
                            activate
                            return "FOUND"
                        end if
                    end repeat
                end repeat
            end tell
            return "NONE"
            """
            if runFocusScript(scriptSource) { return true }
        }

        return false
    }

    private static func runFocusScript(_ source: String) -> Bool {
        guard let script = NSAppleScript(source: source) else { return false }
        var errorDict: NSDictionary?
        let result = script.executeAndReturnError(&errorDict)
        if errorDict != nil { return false }
        return result.stringValue == "FOUND"
    }
}
