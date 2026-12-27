import AppKit
import SilingCore
import WebKit

private final class QuickNoteNSPanel: NSPanel {
    var onEscape: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if handleStandardEditKeyEquivalent(event) {
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    override func cancelOperation(_ sender: Any?) {
        onEscape?()
    }
}

/// Independent draggable, resizable, always-on-top Quick Note ("随手记") floating window (`?view=scratchpad`).
///
/// Modeled after VS Code's untitled scratchpad + hot-exit workflow:
/// - Triggered anywhere via `⌥N`, the floating dock button, Quick Launcher, or menu bar.
/// - Keeps its `WKWebView` warm across hide/show cycles so re-opening takes <20ms with immediate editor focus.
/// - Stays pinned above regular apps until hidden via `⌥N`, `Esc` (when no inline popover is open), or close button.
final class QuickNotePanelController: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, NSWindowDelegate {
    struct Callbacks {
        let onOpenInLibrary: (String) -> Void
        let onOpenNote: (String, String) -> Void
    }

    private static let frameDefaultsKey = "Siling.quickNoteFrame"
    private static let sizeDefaultsKey = "Siling.quickNoteSize"
    private static let messageHandlerName = "quickNote"
    private static let defaultSize = NSSize(width: 560, height: 440)

    private let client: DshClient
    private let callbacks: Callbacks
    private let panel: QuickNoteNSPanel
    private let webView: WKWebView
    private var previousApp: NSRunningApplication?
    private var loadedPort: Int?
    private var isPageLoaded = false
    private var isApplyingProgrammaticFrame = false
    private var pendingCreateNew = false
    private var keyMonitor: Any?

    var isVisible: Bool { panel.isVisible }

    init(client: DshClient, callbacks: Callbacks) {
        self.client = client
        self.callbacks = callbacks

        let preferredSize = QuickNotePanelController.savedSize() ?? Self.defaultSize
        let initialRect = QuickNotePanelController.savedFrame() ?? QuickNotePanelController.defaultFrame(size: preferredSize)
        let style: NSWindow.StyleMask = [.titled, .closable, .resizable, .utilityWindow, .nonactivatingPanel]
        self.panel = QuickNoteNSPanel(
            contentRect: NSRect(origin: .zero, size: initialRect.size),
            styleMask: style,
            backing: .buffered,
            defer: false
        )

        let webConfig = WKWebViewConfiguration()
        webConfig.preferences.javaScriptCanOpenWindowsAutomatically = true
        let contentController = WKUserContentController()
        webConfig.userContentController = contentController
        self.webView = WKWebView(frame: NSRect(origin: .zero, size: initialRect.size), configuration: webConfig)

        super.init()

        contentController.add(self, name: Self.messageHandlerName)

        panel.title = "Siling · 随手记"
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isMovableByWindowBackground = true
        panel.minSize = NSSize(width: 400, height: 300)
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.level = .floating
        panel.delegate = self
        panel.onEscape = { [weak self] in
            guard let self else { return }
            if !self.isPageLoaded {
                self.hide(restoreFocus: true)
            }
        }

        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.autoresizingMask = [.width, .height]
        panel.contentView = webView
        applyFrame(initialRect)

        installFallbackEscapeMonitor()
    }

    deinit {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: Self.messageHandlerName)
        if let monitor = keyMonitor {
            NSEvent.removeMonitor(monitor)
        }
    }

    private func installFallbackEscapeMonitor() {
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.panel.isKeyWindow else { return event }
            if !self.isPageLoaded && event.keyCode == 53 && event.modifierFlags.intersection(.deviceIndependentFlagsMask).isEmpty {
                self.hide(restoreFocus: true)
                return nil
            }
            return event
        }
    }

    func toggle(nearDockFrame dockFrame: NSRect?, returningFocusTo app: NSRunningApplication? = nil) {
        if panel.isVisible && panel.isKeyWindow {
            hide(restoreFocus: true)
            return
        }
        show(nearDockFrame: dockFrame, returningFocusTo: app, createNew: false)
    }

    func show(
        nearDockFrame dockFrame: NSRect?,
        returningFocusTo app: NSRunningApplication? = nil,
        createNew: Bool = false
    ) {
        if let app {
            previousApp = (app.bundleIdentifier != Bundle.main.bundleIdentifier) ? app : nil
        } else if NSApp.isActive {
            previousApp = nil
        }

        if !panel.isVisible {
            if let saved = Self.savedFrame(), Self.isFrameMostlyVisible(saved) {
                applyFrame(saved)
            } else if let dockFrame {
                applyFrame(anchoredFrame(near: dockFrame))
            } else {
                positionIfOffscreen()
            }
        }

        panel.level = .floating
        panel.makeKeyAndOrderFront(nil)
        if let fr = panel.firstResponder as? NSView {
            if fr !== webView && !fr.isDescendant(of: webView) {
                panel.makeFirstResponder(webView)
            }
        } else {
            panel.makeFirstResponder(webView)
        }

        pendingCreateNew = createNew
        loadIfNeeded()
        if isPageLoaded && loadedPort == client.config.port {
            deliverFocus(createNew: createNew)
            pendingCreateNew = false
        }
    }

    func hide(restoreFocus: Bool = true) {
        saveGeometry()
        panel.orderOut(nil)
        if restoreFocus, NSApp.isActive, let prev = previousApp, !prev.isTerminated {
            prev.activate(options: [])
        }
    }

    func reload() {
        loadedPort = nil
        isPageLoaded = false
        if panel.isVisible {
            loadIfNeeded(force: true)
        }
    }

    private func loadIfNeeded(force: Bool = false) {
        let port = client.config.port
        if !force && loadedPort == port && webView.url != nil {
            return
        }
        isPageLoaded = false
        showStatusHTML(
            title: "正在打开 Siling 随手记…",
            detail: "目标端口 127.0.0.1:\(port)（本地热退出持久化）"
        )
        Task { [weak self] in
            guard let self else { return }
            do {
                let cookies = try await self.client.ensureWorkspaceRunning()
                await MainActor.run {
                    self.injectCookiesAndLoad(cookies: cookies, url: self.client.config.scratchpadViewURL, port: port)
                }
            } catch {
                await MainActor.run {
                    self.showStatusHTML(
                        title: "尚未连接到 Siling 工作台",
                        detail: "\(error.localizedDescription)\n\n请先确认本地工作台（127.0.0.1:\(port)）正在运行。"
                    )
                }
            }
        }
    }

    @MainActor
    private func injectCookiesAndLoad(cookies: [HTTPCookie], url: URL, port: Int) {
        let store = webView.configuration.websiteDataStore.httpCookieStore
        let group = DispatchGroup()
        for cookie in cookies {
            group.enter()
            store.setCookie(cookie) {
                group.leave()
            }
        }
        group.notify(queue: .main) { [weak self] in
            guard let self else { return }
            self.loadedPort = port
            self.webView.load(URLRequest(url: url))
        }
    }

    private func deliverFocus(createNew: Bool) {
        let flag = createNew ? "true" : "false"
        let js = "window.dispatchEvent(new CustomEvent('siling:scratchpad-focus', { detail: { createNew: \(flag) } }));"
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) { [weak self] in
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func showStatusHTML(title: String, detail: String) {
        let escapedTitle = title.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
        let escapedDetail = detail
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: "\n", with: "<br>")
        let html = """
        <!doctype html>
        <html lang="zh-CN">
        <head>
        <meta charset="utf-8">
        <style>
          :root { color-scheme: light dark; }
          body {
            margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center;
            font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
            background: #f7f7f8; color: #1f2328; padding: 24px; box-sizing: border-box;
          }
          @media (prefers-color-scheme: dark) {
            body { background: #181a1f; color: #e6edf3; }
            .card { background: #22262e; border-color: #323844; }
            p { color: #9aa4b2; }
          }
          .card {
            max-width: 380px; width: 100%; padding: 20px 22px; border-radius: 12px;
            background: #ffffff; border: 1px solid #d8dee4; line-height: 1.65;
          }
          h2 { margin: 0 0 8px; font-size: 15px; }
          p { margin: 0; font-size: 13px; color: #59636e; }
        </style>
        </head>
        <body>
          <div class="card">
            <h2>\(escapedTitle)</h2>
            <p>\(escapedDetail)</p>
          </div>
        </body>
        </html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.messageHandlerName,
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            return
        }
        switch action {
        case "close":
            hide(restoreFocus: true)
        case "openInLibrary":
            let pageId = body["pageId"] as? String ?? ""
            callbacks.onOpenInLibrary(pageId)
        case "openNote":
            let target = body["target"] as? String ?? "notes"
            let docId = body["docId"] as? String ?? ""
            callbacks.onOpenNote(target, docId)
        default:
            break
        }
    }

    // MARK: - WKUIDelegate / WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        if url.scheme == "about" || url.host == "127.0.0.1" || url.host == "localhost" {
            decisionHandler(.allow)
            return
        }
        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let url = webView.url, url.host == "127.0.0.1" || url.host == "localhost" else { return }
        isPageLoaded = true
        let createNew = pendingCreateNew
        pendingCreateNew = false
        deliverFocus(createNew: createNew)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
            guard let self, self.isPageLoaded, self.panel.isVisible else { return }
            self.deliverFocus(createNew: false)
        }
    }

    // MARK: - Frame & Size Persistence

    private func applyFrame(_ rect: NSRect) {
        isApplyingProgrammaticFrame = true
        panel.setFrame(rect, display: true)
        isApplyingProgrammaticFrame = false
    }

    func windowDidResize(_ notification: Notification) {
        if !isApplyingProgrammaticFrame && panel.isVisible {
            saveGeometry()
        }
    }

    func windowDidMove(_ notification: Notification) {
        if !isApplyingProgrammaticFrame && panel.isVisible {
            saveGeometry()
        }
    }

    private func saveGeometry() {
        let rect = panel.frame
        guard rect.width >= 400, rect.height >= 300 else { return }
        UserDefaults.standard.set(NSStringFromSize(rect.size), forKey: Self.sizeDefaultsKey)
        UserDefaults.standard.set(NSStringFromRect(rect), forKey: Self.frameDefaultsKey)
    }

    private static func savedSize() -> NSSize? {
        guard let str = UserDefaults.standard.string(forKey: sizeDefaultsKey) else { return nil }
        let sz = NSSizeFromString(str)
        guard sz.width >= 400, sz.height >= 300, sz.width <= 1400, sz.height <= 1100 else { return nil }
        return sz
    }

    private static func savedFrame() -> NSRect? {
        guard let str = UserDefaults.standard.string(forKey: frameDefaultsKey) else { return nil }
        let rect = NSRectFromString(str)
        guard rect.width >= 400, rect.height >= 300, rect.width <= 1400, rect.height <= 1100 else { return nil }
        return rect
    }

    private static func isFrameMostlyVisible(_ rect: NSRect) -> Bool {
        NSScreen.screens.contains { screen in
            let inter = screen.visibleFrame.intersection(rect)
            return !inter.isNull && inter.width >= 160 && inter.height >= 120
        }
    }

    private func anchoredFrame(near dockFrame: NSRect) -> NSRect {
        let preferred = Self.savedSize() ?? Self.defaultSize
        let screen = NSScreen.screens.first(where: { $0.frame.intersects(dockFrame) }) ?? NSScreen.main
        let vis = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let margin: CGFloat = 12
        let gap: CGFloat = 10

        let w = min(max(400, preferred.width), max(400, vis.width - margin * 2))
        let maxH = max(300, vis.height - margin * 2)
        let spaceBelow = dockFrame.minY - gap - (vis.minY + margin)
        let spaceAbove = (vis.maxY - margin) - (dockFrame.maxY + gap)

        let h: CGFloat
        let y: CGFloat
        if spaceBelow >= min(preferred.height, 340) || spaceBelow >= spaceAbove {
            h = min(max(300, preferred.height), max(300, min(spaceBelow, maxH)))
            y = max(vis.minY + margin, dockFrame.minY - gap - h)
        } else {
            h = min(max(300, preferred.height), max(300, min(spaceAbove, maxH)))
            y = min(vis.maxY - margin - h, dockFrame.maxY + gap)
        }

        var x = dockFrame.midX - w / 2.0
        x = max(vis.minX + margin, min(x, vis.maxX - w - margin))
        return NSRect(x: round(x), y: round(y), width: round(w), height: round(h))
    }

    private static func defaultFrame(size: NSSize = defaultSize) -> NSRect {
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let w = min(max(400, size.width), max(400, screen.width - 48))
        let h = min(max(300, size.height), max(300, screen.height - 80))
        let x = round(screen.midX - w / 2.0)
        let y = round(screen.midY - h / 2.0 + 36)
        return NSRect(x: x, y: y, width: w, height: h)
    }

    private func positionIfOffscreen() {
        if !Self.isFrameMostlyVisible(panel.frame) {
            applyFrame(Self.defaultFrame(size: Self.savedSize() ?? Self.defaultSize))
        }
    }
}
