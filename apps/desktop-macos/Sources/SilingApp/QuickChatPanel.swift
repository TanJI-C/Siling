import AppKit
import SilingCore
import WebKit

private final class QuickChatNSPanel: NSPanel {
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

/// Independent draggable, resizable, always-on-top Quick Chat floating window (`?view=quick-chat`).
///
/// Anchors near the macOS floating dock on initial open (clamped safely on-screen) and remembers
/// user-dragged geometry thereafter. Stays pinned always-on-top when focus returns to other apps
/// until manually closed or dismissed with `Esc` while focused.
final class QuickChatPanelController: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, NSWindowDelegate {
    struct Callbacks {
        let onOpenInAgentBase: (String) -> Void
        let onClipUpdated: (Int) -> Void
    }

    private struct PendingContext {
        let attach: Bool
        let contextKind: String // "selection" | "screenshot" | "webpage"
        let html: String
        let text: String
        let sourceApp: String
        let bundleId: String
        let windowTitle: String
        let pageUrl: String
        let imageDataBase64: String
        let imageName: String
        let imageMimeType: String
    }

    private static let legacyFrameDefaultsKey = "Siling.quickChatFrame"
    private static let sizeDefaultsKey = "Siling.quickChatSize"
    private static let messageHandlerName = "quickChat"
    private static let defaultSize = NSSize(width: 460, height: 540)
    private static let maxSelectionTextChars = 120_000
    private static let maxSelectionHTMLChars = 480_000

    private let client: DshClient
    private let callbacks: Callbacks
    private let panel: QuickChatNSPanel
    private let webView: WKWebView
    private var previousApp: NSRunningApplication?
    private var loadedPort: Int?
    private var isPageLoaded = false
    private var isApplyingProgrammaticFrame = false
    private var pendingContext: PendingContext?
    private var keyMonitor: Any?

    var isVisible: Bool { panel.isVisible }

    init(client: DshClient, callbacks: Callbacks) {
        self.client = client
        self.callbacks = callbacks

        // Purge legacy absolute-position frame key so Quick Chat always re-anchors below the floating dock.
        UserDefaults.standard.removeObject(forKey: Self.legacyFrameDefaultsKey)
        let preferredSize = QuickChatPanelController.savedSize() ?? Self.defaultSize
        let initialRect = QuickChatPanelController.defaultFrame(size: preferredSize)
        let style: NSWindow.StyleMask = [.titled, .closable, .resizable, .utilityWindow, .nonactivatingPanel]
        self.panel = QuickChatNSPanel(contentRect: NSRect(origin: .zero, size: preferredSize), styleMask: style, backing: .buffered, defer: false)

        let webConfig = WKWebViewConfiguration()
        webConfig.preferences.javaScriptCanOpenWindowsAutomatically = true
        let contentController = WKUserContentController()
        webConfig.userContentController = contentController
        self.webView = WKWebView(frame: NSRect(origin: .zero, size: preferredSize), configuration: webConfig)

        super.init()

        contentController.add(self, name: Self.messageHandlerName)

        panel.title = "Siling · 随心聊"
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isMovableByWindowBackground = true
        panel.minSize = NSSize(width: 380, height: 360)
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.level = .floating
        panel.delegate = self
        panel.onEscape = { [weak self] in self?.hide(restoreFocus: true) }

        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.autoresizingMask = [.width, .height]
        panel.contentView = webView
        applyFrame(initialRect)

        installEscapeMonitor()
    }

    deinit {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: Self.messageHandlerName)
        if let monitor = keyMonitor {
            NSEvent.removeMonitor(monitor)
        }
    }

    private func installEscapeMonitor() {
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.panel.isKeyWindow else { return event }
            if event.keyCode == 53 && event.modifierFlags.intersection(.deviceIndependentFlagsMask).isEmpty {
                self.hide(restoreFocus: true)
                return nil
            }
            return event
        }
    }

    /// Entry A (floating dock button): toggles/opens Quick Chat cleanly WITHOUT attaching context.
    func toggleFromDock(nearDockFrame dockFrame: NSRect?, returningFocusTo app: NSRunningApplication? = nil) {
        if panel.isVisible && panel.isKeyWindow {
            hide(restoreFocus: true)
            return
        }
        show(
            nearDockFrame: dockFrame,
            returningFocusTo: app,
            selectionHTML: "",
            selectionText: "",
            sourceApp: "",
            sourceBundleId: "",
            windowTitle: "",
            attachSelection: false
        )
    }

    /// Opens Quick Chat anchored near the floating dock
    /// and optionally attaches selected rich HTML + plain text (`⌥S`), a screenshot image (`F1`),
    /// or rich webpage context from the Chrome companion extension.
    func show(
        nearDockFrame dockFrame: NSRect?,
        returningFocusTo app: NSRunningApplication? = nil,
        selectionHTML: String = "",
        selectionText: String = "",
        sourceApp: String = "",
        sourceBundleId: String = "",
        windowTitle: String = "",
        attachSelection: Bool = false,
        pageUrl: String = "",
        imageDataBase64: String = "",
        imageName: String = "",
        imageMimeType: String = "image/png",
        contextKind: String = ""
    ) {
        if let app {
            previousApp = (app.bundleIdentifier != Bundle.main.bundleIdentifier) ? app : nil
        } else if NSApp.isActive {
            previousApp = nil
        }

        if !panel.isVisible {
            if let dockFrame {
                applyFrame(anchoredFrame(near: dockFrame))
            } else {
                positionIfOffscreen()
            }
        }

        // Always keep pinned floating above regular windows (失焦常驻置顶) without activating the main window.
        panel.level = .floating
        panel.makeKeyAndOrderFront(nil)
        if let fr = panel.firstResponder as? NSView {
            if fr !== webView && !fr.isDescendant(of: webView) {
                panel.makeFirstResponder(webView)
            }
        } else {
            panel.makeFirstResponder(webView)
        }

        let boundedHTML = selectionHTML.count > Self.maxSelectionHTMLChars
            ? String(selectionHTML.prefix(Self.maxSelectionHTMLChars))
            : selectionHTML
        let boundedText = selectionText.count > Self.maxSelectionTextChars
            ? String(selectionText.prefix(Self.maxSelectionTextChars))
            : selectionText
        let hasText = !boundedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasHTML = !boundedHTML.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasImage = !imageDataBase64.isEmpty
        let resolvedKind: String
        if !contextKind.isEmpty {
            resolvedKind = contextKind
        } else if hasImage {
            resolvedKind = "screenshot"
        } else if !pageUrl.isEmpty {
            resolvedKind = "webpage"
        } else {
            resolvedKind = "selection"
        }
        let ctx = PendingContext(
            attach: (attachSelection && (hasText || hasHTML || hasImage)) || hasImage,
            contextKind: resolvedKind,
            html: boundedHTML,
            text: boundedText,
            sourceApp: sourceApp,
            bundleId: sourceBundleId,
            windowTitle: windowTitle,
            pageUrl: pageUrl,
            imageDataBase64: imageDataBase64,
            imageName: imageName.isEmpty ? "screenshot.png" : imageName,
            imageMimeType: imageMimeType.isEmpty ? "image/png" : imageMimeType
        )
        pendingContext = ctx
        loadIfNeeded()
        if isPageLoaded && loadedPort == client.config.port {
            deliverPendingContext()
        }
    }

    func hide(restoreFocus: Bool = true) {
        saveSize()
        panel.orderOut(nil)
        if restoreFocus, NSApp.isActive, let prev = previousApp, !prev.isTerminated {
            prev.activate(options: [])
        }
    }

    func reload() {
        loadedPort = nil
        isPageLoaded = false
        loadIfNeeded(force: true)
    }

    private func loadIfNeeded(force: Bool = false) {
        let port = client.config.port
        if !force && loadedPort == port && webView.url != nil {
            return
        }
        isPageLoaded = false
        showStatusHTML(
            title: "正在连接 Library 随心聊…",
            detail: "目标端口 127.0.0.1:\(port)（默认使用 DSH 内置运行时）"
        )
        Task { [weak self] in
            guard let self else { return }
            do {
                let cookies = try await self.client.ensureWorkspaceRunning()
                await MainActor.run {
                    self.injectCookiesAndLoad(cookies: cookies, url: self.client.config.quickChatViewURL, port: port)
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

    private func serializedContextJSON(_ ctx: PendingContext) -> String? {
        var dict: [String: Any] = [
            "attach": ctx.attach,
            "contextKind": ctx.contextKind,
            "html": ctx.html,
            "text": ctx.text,
            "sourceApp": ctx.sourceApp,
            "bundleId": ctx.bundleId,
            "windowTitle": ctx.windowTitle,
            "pageUrl": ctx.pageUrl,
        ]
        if !ctx.imageDataBase64.isEmpty {
            dict["imageDataBase64"] = ctx.imageDataBase64
            dict["imageName"] = ctx.imageName
            dict["imageMimeType"] = ctx.imageMimeType
        }
        guard let data = try? JSONSerialization.data(withJSONObject: dict),
              let jsonStr = String(data: data, encoding: .utf8) else {
            return nil
        }
        return jsonStr
    }

    private func deliverPendingContext() {
        guard let ctx = pendingContext else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) { [weak self] in
                self?.webView.evaluateJavaScript(
                    "window.dispatchEvent(new CustomEvent('siling:quick-chat-focus'));",
                    completionHandler: nil
                )
            }
            return
        }
        pendingContext = nil
        guard let jsonStr = serializedContextJSON(ctx) else { return }
        let js = """
        (function() {
          var payload = \(jsonStr);
          if (window.__libraryQuickChatReady) {
            window.dispatchEvent(new CustomEvent('siling:quick-chat-context', { detail: payload }));
          } else {
            window.__libraryPendingQuickChatContext = payload;
          }
        })();
        """
        DispatchQueue.main.async { [weak self] in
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
        case "openInAgentBase":
            let sessionKey = body["sessionKey"] as? String ?? ""
            callbacks.onOpenInAgentBase(sessionKey)
        case "clipUpdated":
            if let count = body["count"] as? Int {
                callbacks.onClipUpdated(count)
            }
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
        guard let url = webView.url, url.host == "127.0.0.1" || url.host == "localhost" else { return }
        isPageLoaded = true
        // Deliver right away and once more after 250ms in case React bundle is still bootstrapping
        let savedPending = pendingContext
        deliverPendingContext()
        if let savedPending, let jsonStr = serializedContextJSON(savedPending) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                guard let self, self.isPageLoaded else { return }
                let js = """
                (function() {
                  if (!window.__libraryQuickChatReady) {
                    window.__libraryPendingQuickChatContext = \(jsonStr);
                  } else {
                    window.dispatchEvent(new CustomEvent('siling:quick-chat-focus'));
                  }
                })();
                """
                self.webView.evaluateJavaScript(js, completionHandler: nil)
            }
        }
    }

    private func openExternally(_ url: URL) {
        if url.host == "127.0.0.1" && url.path == "/",
           let loginURL = client.config.discoverLoginURL() {
            NSWorkspace.shared.open(loginURL)
            return
        }
        NSWorkspace.shared.open(url)
    }

    // MARK: - Anchoring & Size Persistence

    private func applyFrame(_ rect: NSRect) {
        isApplyingProgrammaticFrame = true
        panel.setFrame(rect, display: true)
        isApplyingProgrammaticFrame = false
    }

    private func anchoredFrame(near dockFrame: NSRect) -> NSRect {
        let preferred = Self.savedSize() ?? Self.defaultSize
        let screen = NSScreen.screens.first(where: { $0.frame.intersects(dockFrame) }) ?? NSScreen.main
        let vis = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let margin: CGFloat = 10
        let gap: CGFloat = 8

        let maxW = max(380, vis.width - margin * 2)
        let w = min(max(380, preferred.width), maxW)
        let maxH = max(360, vis.height - margin * 2)

        let spaceBelow = dockFrame.minY - gap - (vis.minY + margin)
        let spaceAbove = (vis.maxY - margin) - (dockFrame.maxY + gap)

        let h: CGFloat
        let y: CGFloat
        if spaceBelow >= min(preferred.height, 360) || spaceBelow >= spaceAbove {
            h = min(max(360, preferred.height), max(360, min(spaceBelow, maxH)))
            y = max(vis.minY + margin, dockFrame.minY - gap - h)
        } else {
            h = min(max(360, preferred.height), max(360, min(spaceAbove, maxH)))
            y = min(vis.maxY - margin - h, dockFrame.maxY + gap)
        }

        // Align right edges beneath expanded dock (underneath the Quick Chat button);
        // center beneath the collapsed mini-pill when dock is narrower than the popup.
        var x: CGFloat
        if dockFrame.width >= w {
            x = dockFrame.maxX - w
        } else {
            x = dockFrame.midX - w / 2.0
        }
        x = max(vis.minX + margin, min(x, vis.maxX - w - margin))

        return NSRect(x: round(x), y: round(y), width: round(w), height: round(h))
    }

    func windowDidResize(_ notification: Notification) {
        if !isApplyingProgrammaticFrame && panel.isVisible {
            saveSize()
        }
    }

    private func saveSize() {
        let sz = panel.frame.size
        guard sz.width >= 380, sz.height >= 360 else { return }
        UserDefaults.standard.set(NSStringFromSize(sz), forKey: Self.sizeDefaultsKey)
    }

    private static func savedSize() -> NSSize? {
        guard let str = UserDefaults.standard.string(forKey: sizeDefaultsKey) else { return nil }
        let sz = NSSizeFromString(str)
        guard sz.width >= 380, sz.height >= 360, sz.width <= 1200, sz.height <= 1000 else { return nil }
        return sz
    }

    private static func defaultFrame(size: NSSize = defaultSize) -> NSRect {
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let w = min(max(380, size.width), max(380, screen.width - 48))
        let h = min(max(360, size.height), max(360, screen.height - 80))
        let x = screen.maxX - w - 28
        let y = screen.maxY - h - 76
        return NSRect(x: x, y: y, width: w, height: h)
    }

    private func positionIfOffscreen() {
        let visible = NSScreen.screens.contains { $0.visibleFrame.intersects(panel.frame) }
        if !visible {
            applyFrame(Self.defaultFrame(size: Self.savedSize() ?? Self.defaultSize))
        }
    }
}
