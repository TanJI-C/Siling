import AppKit
import SilingCore
import WebKit

private final class ClipNSPanel: NSPanel {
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

final class FloatingClipController: NSObject, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
    private static let frameDefaultsKey = "Siling.panelFrame"

    private let client: DshClient
    private let panel: ClipNSPanel
    private let webView: WKWebView
    private var previousApp: NSRunningApplication?
    private var loadedPort: Int?
    private var keyMonitor: Any?

    var isVisible: Bool { panel.isVisible }

    init(client: DshClient) {
        self.client = client

        let initialRect = FloatingClipController.savedFrame() ?? FloatingClipController.defaultFrame()
        let style: NSWindow.StyleMask = [.titled, .closable, .resizable, .utilityWindow, .nonactivatingPanel]
        self.panel = ClipNSPanel(contentRect: initialRect, styleMask: style, backing: .buffered, defer: false)

        let webConfig = WKWebViewConfiguration()
        webConfig.preferences.javaScriptCanOpenWindowsAutomatically = true
        self.webView = WKWebView(frame: initialRect, configuration: webConfig)

        super.init()

        panel.title = "Siling · 随手剪藏"
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.minSize = NSSize(width: 420, height: 480)
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.level = client.config.alwaysOnTop ? .floating : .normal
        panel.delegate = self
        panel.onEscape = { [weak self] in self?.hide(restoreFocus: true) }

        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.autoresizingMask = [.width, .height]
        panel.contentView = webView

        installEscapeMonitor()
    }

    deinit {
        if let monitor = keyMonitor {
            NSEvent.removeMonitor(monitor)
        }
    }

    private func installEscapeMonitor() {
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.panel.isKeyWindow else { return event }
            // Esc key (keyCode 53) without modifiers hides the floating panel and returns focus
            if event.keyCode == 53 && event.modifierFlags.intersection(.deviceIndependentFlagsMask).isEmpty {
                self.hide(restoreFocus: true)
                return nil
            }
            return event
        }
    }

    func applyAlwaysOnTop(_ enabled: Bool) {
        panel.level = enabled ? .floating : .normal
    }

    func show(returningFocusTo app: NSRunningApplication? = nil) {
        if let app {
            previousApp = (app.bundleIdentifier != Bundle.main.bundleIdentifier) ? app : nil
        } else if NSApp.isActive {
            previousApp = nil
        }
        positionIfOffscreen()
        panel.makeKeyAndOrderFront(nil)
        if let fr = panel.firstResponder as? NSView {
            if fr !== webView && !fr.isDescendant(of: webView) {
                panel.makeFirstResponder(webView)
            }
        } else {
            panel.makeFirstResponder(webView)
        }
        loadIfNeeded()
        notifyFocusInput()
    }

    func hide(restoreFocus: Bool = true) {
        saveFrame()
        panel.orderOut(nil)
        if restoreFocus, NSApp.isActive, let prev = previousApp, !prev.isTerminated {
            prev.activate(options: [])
        }
    }

    func toggle(returningFocusTo app: NSRunningApplication? = nil) {
        if panel.isVisible && panel.isKeyWindow {
            hide(restoreFocus: true)
        } else {
            show(returningFocusTo: app)
        }
    }

    func reload() {
        loadedPort = nil
        loadIfNeeded(force: true)
    }

    func notifyClipUpdated() {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.loadedPort == self.client.config.port else { return }
            self.webView.evaluateJavaScript(
                "window.dispatchEvent(new CustomEvent('siling:clip-updated'));",
                completionHandler: nil
            )
        }
    }

    func notifyFocusInput() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
            self?.webView.evaluateJavaScript(
                "window.dispatchEvent(new CustomEvent('siling:clip-focus-input'));",
                completionHandler: nil
            )
        }
    }

    private func loadIfNeeded(force: Bool = false) {
        let port = client.config.port
        if !force && loadedPort == port && webView.url != nil {
            notifyClipUpdated()
            return
        }
        showStatusHTML(
            title: "正在连接 Library 随手剪藏…",
            detail: "目标端口 127.0.0.1:\(port)（若工作台尚未启动，将自动在后台拉起）"
        )
        Task { [weak self] in
            guard let self else { return }
            do {
                let cookies = try await self.client.ensureWorkspaceRunning()
                _ = await self.client.flushOfflineQueue()
                await MainActor.run {
                    self.injectCookiesAndLoad(cookies: cookies, url: self.client.config.clipViewURL, port: port)
                }
            } catch {
                await MainActor.run {
                    self.showStatusHTML(
                        title: "尚未连接到 Siling 工作台",
                        detail: "\(error.localizedDescription)\n\n可先运行 apps/workspace/launch.py，或点击菜单栏「重新连接浮窗」。离线划词片段已安全暂存在本地队列中。"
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
            max-width: 420px; width: 100%; padding: 20px 22px; border-radius: 12px;
            background: #ffffff; border: 1px solid #d8dee4; line-height: 1.65;
          }
          h2 { margin: 0 0 8px; font-size: 16px; }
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

    // MARK: - WKUIDelegate / WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            openExternally(url)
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
        openExternally(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        notifyFocusInput()
    }

    private func openExternally(_ url: URL) {
        if url.host == "127.0.0.1" && url.path == "/",
           let loginURL = client.config.discoverLoginURL() {
            NSWorkspace.shared.open(loginURL)
            return
        }
        NSWorkspace.shared.open(url)
    }

    // MARK: - Frame Persistence

    func windowDidResize(_ notification: Notification) { saveFrame() }
    func windowDidMove(_ notification: Notification) { saveFrame() }

    private func saveFrame() {
        UserDefaults.standard.set(NSStringFromRect(panel.frame), forKey: Self.frameDefaultsKey)
    }

    private static func savedFrame() -> NSRect? {
        guard let str = UserDefaults.standard.string(forKey: frameDefaultsKey) else { return nil }
        let rect = NSRectFromString(str)
        return rect.width >= 380 && rect.height >= 400 ? rect : nil
    }

    private static func defaultFrame() -> NSRect {
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let width: CGFloat = min(560, screen.width * 0.42)
        let height: CGFloat = min(760, screen.height * 0.84)
        let x = screen.maxX - width - 24
        let y = screen.maxY - height - 24
        return NSRect(x: x, y: y, width: width, height: height)
    }

    private func positionIfOffscreen() {
        let onAnyScreen = NSScreen.screens.contains { $0.visibleFrame.intersects(panel.frame) }
        if !onAnyScreen {
            panel.setFrame(Self.defaultFrame(), display: true)
        }
    }
}
