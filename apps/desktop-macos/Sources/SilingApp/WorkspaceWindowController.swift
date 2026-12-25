import AppKit
import SilingCore
import WebKit

private final class WorkspaceWKWebView: WKWebView {
    var lastLeftMouseDownEvent: NSEvent?
    var lastLeftMouseDownTimestamp: TimeInterval = 0

    override func mouseDown(with event: NSEvent) {
        lastLeftMouseDownEvent = event
        lastLeftMouseDownTimestamp = ProcessInfo.processInfo.systemUptime
        super.mouseDown(with: event)
    }
}

/// Native macOS main application window hosting the full Library Workspace inside system WebKit (`WKWebView`).
///
/// Design goals:
/// - Reuses the existing lightweight local DSH Host (`127.0.0.1:<port>`) and `DshClient` owner-cookie auth
///   without sacrificing the 90% Host memory optimizations or spawning a separate Electron/Chromium runtime.
/// - Uses persistent `WKWebsiteDataStore.default()` so workspace layout, theme, and session preferences survive restarts.
/// - Implements full native macOS browser delegates: JS alert/confirm/prompt sheets, `<input type="file">` (`NSOpenPanel`),
///   file downloads (`WKDownloadDelegate` -> `~/Downloads`), external link handoff to default browser,
///   in-place `<16ms` hash navigation between workspaces, zoom persistence, and Safari Web Inspector (`isInspectable = true`).
/// - Hides cleanly on close (`⌘W` / red traffic light) without destroying active SSE/editor state, while offering
///   an explicit memory-hibernation helper (`hibernateAndHide()`) when desired.
final class WorkspaceWindowController: NSObject,
    WKNavigationDelegate,
    WKUIDelegate,
    WKDownloadDelegate,
    WKScriptMessageHandler,
    NSWindowDelegate
{
    struct Callbacks {
        let onVisibilityChanged: (Bool) -> Void
        let onToast: (String, TimeInterval) -> Void
        let onOpenPreferences: () -> Void
        let onOpenLog: () -> Void
        var onDiagnostic: ((String) -> Void)? = nil
    }

    private static let frameDefaultsKey = "Siling.mainWindowFrame"
    private static let zoomDefaultsKey = "Siling.mainWindowZoom"
    private static let messageHandlerName = "nativeWorkspace"
    private static let mergedTopBarHeight: CGFloat = 44

    private let client: DshClient
    private let callbacks: Callbacks
    private let window: NSWindow
    private let webView: WorkspaceWKWebView
    private var loadedPort: Int?
    private var isPageLoaded = false
    private var isLoadingConnection = false
    private var pendingFragment: String?
    private var pendingSettingsTab: String?
    private var currentHash: String = ""
    private var downloadDestinations: [ObjectIdentifier: URL] = [:]
    private(set) var lastDownloadedURL: URL?

    var isVisible: Bool { window.isVisible }

    init(client: DshClient, callbacks: Callbacks) {
        self.client = client
        self.callbacks = callbacks

        let initialRect = Self.savedFrame() ?? Self.defaultFrame()
        let style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
        self.window = NSWindow(contentRect: initialRect, styleMask: style, backing: .buffered, defer: false)

        let webConfig = WKWebViewConfiguration()
        webConfig.websiteDataStore = .default()
        webConfig.preferences.javaScriptCanOpenWindowsAutomatically = true
        webConfig.preferences.setValue(true, forKey: "developerExtrasEnabled")

        let contentController = WKUserContentController()
        let earlyFlagScript = WKUserScript(
            source: """
            (() => {
              window.__SILING_NATIVE_MAC_APP__ = true;
              const apply = () => {
                const root = document.documentElement;
                if (!root) return;
                root.dataset.nativeMacApp = '1';
                if (!root.style.getPropertyValue('--native-mac-topbar-left-inset')) {
                  root.style.setProperty('--native-mac-topbar-left-inset', '80px');
                }
                if (!document.getElementById('native-mac-merged-topbar-style')) {
                  const style = document.createElement('style');
                  style.id = 'native-mac-merged-topbar-style';
                  style.textContent = `
                    :root[data-native-mac-app="1"] header.uaw-topbar,
                    :root[data-native-mac-app="1"] header.lw-top,
                    :root[data-native-mac-app="1"] header.rd-catalog-bar.lw-top,
                    :root[data-native-mac-app="1"] header.mail-topbar {
                      padding-left: var(--native-mac-topbar-left-inset, 80px);
                      user-select: none;
                      -webkit-user-select: none;
                    }
                  `;
                  (document.head || root).appendChild(style);
                }
              };
              apply();
              document.addEventListener('DOMContentLoaded', apply, { once: true });
            })();
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        contentController.addUserScript(earlyFlagScript)

        let bridgeScript = WKUserScript(
            source: """
            (() => {
              window.__SILING_NATIVE_MAC_APP__ = true;
              document.documentElement.dataset.nativeMacApp = '1';
              const postMsg = (payload) => {
                try {
                  window.webkit?.messageHandlers?.nativeWorkspace?.postMessage(payload);
                } catch {}
              };
              const postHash = () => {
                postMsg({
                  type: 'hashChanged',
                  hash: String(window.location.hash || ''),
                  title: String(document.title || '')
                });
              };
              window.addEventListener('hashchange', postHash);
              window.addEventListener('load', postHash);
              const origPush = history.pushState.bind(history);
              const origReplace = history.replaceState.bind(history);
              history.pushState = function(...args) { const r = origPush(...args); postHash(); return r; };
              history.replaceState = function(...args) { const r = origReplace(...args); postHash(); return r; };
              setTimeout(postHash, 150);

              // Enable native macOS window dragging & double-click zoom on empty areas of the merged 44px topbar.
              const TOPBAR_SEL = '.uaw-topbar, .lw-top, .mail-topbar';
              const INTERACTIVE_SEL = 'button, a, input, select, textarea, label, [role="button"], [role="menuitem"], [contenteditable="true"], .lw-ws-switch, .mail-search-box, .lw-nav';
              document.addEventListener('mousedown', (e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
                const target = e.target instanceof Element ? e.target : null;
                if (!target) return;
                const bar = target.closest(TOPBAR_SEL);
                if (!bar) return;
                if (target.closest(INTERACTIVE_SEL)) return;
                e.preventDefault();
                if (e.detail === 2) {
                  postMsg({ type: 'titlebarDoubleClick' });
                } else if (e.detail === 1) {
                  postMsg({ type: 'titlebarDrag' });
                }
              }, true);
            })();
            """,
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true
        )
        contentController.addUserScript(bridgeScript)
        webConfig.userContentController = contentController

        self.webView = WorkspaceWKWebView(frame: NSRect(origin: .zero, size: initialRect.size), configuration: webConfig)

        super.init()

        contentController.add(self, name: Self.messageHandlerName)

        window.title = "Siling"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.minSize = NSSize(width: 900, height: 600)
        window.isReleasedWhenClosed = false
        window.collectionBehavior = [.fullScreenPrimary]
        window.tabbingMode = .disallowed
        window.delegate = self

        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.isInspectable = true
        webView.autoresizingMask = [.width, .height]
        webView.pageZoom = Self.savedZoom()

        window.contentView = webView
        repositionTrafficLights()
    }

    deinit {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: Self.messageHandlerName)
    }

    // MARK: - Window Presentation & Navigation

    func show(fragment: String? = nil) {
        let normalizedFragment = Self.normalizeFragment(fragment)
        if !normalizedFragment.isEmpty {
            pendingFragment = normalizedFragment
        }

        positionIfOffscreen()
        if window.isMiniaturized {
            window.deminiaturize(nil)
        }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        repositionTrafficLights()
        DispatchQueue.main.async { [weak self] in
            self?.repositionTrafficLights()
        }
        callbacks.onVisibilityChanged(true)

        let port = client.config.port
        if isPageLoaded && loadedPort == port && webView.url?.host == "127.0.0.1" {
            if !normalizedFragment.isEmpty {
                applyFragmentInPlace(normalizedFragment)
                pendingFragment = nil
            }
            return
        }
        loadIfNeeded(force: false)
    }

    func hide() {
        saveFrame()
        window.orderOut(nil)
        callbacks.onVisibilityChanged(false)
    }

    /// Releases the WebKit content process memory cleanly while keeping the native helper/dock alive.
    func hibernateAndHide() {
        saveFrame()
        loadedPort = nil
        isPageLoaded = false
        pendingFragment = nil
        webView.load(URLRequest(url: URL(string: "about:blank")!))
        window.orderOut(nil)
        callbacks.onVisibilityChanged(false)
        callbacks.onToast("主窗口已休眠释放 WebKit 内存（点击随时恢复）", 2.4)
    }

    func toggle() {
        if window.isVisible && window.isKeyWindow {
            hide()
        } else {
            show()
        }
    }

    func reload(forceReauth: Bool = false) {
        if forceReauth {
            client.clearCookies()
            loadedPort = nil
            isPageLoaded = false
            loadIfNeeded(force: true)
            return
        }
        if isPageLoaded && loadedPort == client.config.port && webView.url?.host == "127.0.0.1" {
            webView.reload()
        } else {
            loadedPort = nil
            isPageLoaded = false
            loadIfNeeded(force: true)
        }
    }

    func switchWorkspace(fragment: String) {
        show(fragment: fragment)
    }

    /// Shows the main workspace window and opens the single unified 「Siling 设置」 modal on `tab`.
    func openUnifiedSettings(tab: String = "general") {
        let cleanTab = tab.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "general" : tab
        pendingSettingsTab = cleanTab
        show(fragment: nil)
        let port = client.config.port
        if isPageLoaded && loadedPort == port && webView.url?.host == "127.0.0.1" {
            pendingSettingsTab = nil
            dispatchOpenSettingsInPlace(tab: cleanTab)
        }
    }

    private func dispatchOpenSettingsInPlace(tab: String) {
        guard let encoded = try? JSONSerialization.data(withJSONObject: tab, options: [.fragmentsAllowed]),
              let jsLiteral = String(data: encoded, encoding: .utf8) else {
            return
        }
        let js = """
        (() => {
          const tab = \(jsLiteral);
          window.__SILING_PENDING_SETTINGS_TAB__ = tab;
          window.dispatchEvent(new CustomEvent('workspace:open-settings', { detail: { tab } }));
        })();
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    func openCurrentInDefaultBrowser() {
        let fragment = currentHash
        if let loginURL = client.config.discoverLoginURL() {
            let url = Self.appendFragment(fragment, to: loginURL)
            NSWorkspace.shared.open(url)
            return
        }
        let fallback = client.config.workspaceURL(fragment: fragment)
        NSWorkspace.shared.open(fallback)
    }

    // MARK: - Zoom Controls

    func zoomIn() {
        applyZoom(min(2.0, webView.pageZoom + 0.1))
    }

    func zoomOut() {
        applyZoom(max(0.6, webView.pageZoom - 0.1))
    }

    func resetZoom() {
        applyZoom(1.0)
    }

    private func applyZoom(_ value: CGFloat) {
        let rounded = (value * 10).rounded() / 10
        webView.pageZoom = rounded
        UserDefaults.standard.set(Double(rounded), forKey: Self.zoomDefaultsKey)
        let pct = Int((rounded * 100).rounded())
        callbacks.onToast("页面缩放：\(pct)%", 1.4)
    }

    private static func savedZoom() -> CGFloat {
        let raw = UserDefaults.standard.double(forKey: zoomDefaultsKey)
        guard raw >= 0.6 && raw <= 2.0 else { return 1.0 }
        return CGFloat(raw)
    }

    // MARK: - Connection & Cookie Bootstrap

    private func loadIfNeeded(force: Bool = false, forceAutoStart: Bool = false) {
        let port = client.config.port
        if !force && loadedPort == port && isPageLoaded && webView.url?.host == "127.0.0.1" {
            return
        }
        if isLoadingConnection && !force {
            return
        }
        isLoadingConnection = true
        isPageLoaded = false

        showStatusHTML(
            title: "正在启动 Siling…",
            detail: "正在连接本地服务 127.0.0.1:\(port)（若服务尚未启动，将自动在后台拉起）",
            showActions: false
        )

        Task { [weak self] in
            guard let self else { return }
            do {
                let cookies = try await self.client.ensureWorkspaceRunning(forceAutoStart: forceAutoStart) { [weak self] step in
                    DispatchQueue.main.async {
                        self?.updateStatusDetail(step)
                    }
                }
                let targetURL = self.client.config.workspaceURL(fragment: self.pendingFragment ?? "")
                await MainActor.run {
                    self.isLoadingConnection = false
                    self.injectCookiesAndLoad(cookies: cookies, url: targetURL, port: port)
                }
            } catch {
                await MainActor.run {
                    self.isLoadingConnection = false
                    self.showStatusHTML(
                        title: "尚未连接到本地工作台",
                        detail: "\(error.localizedDescription)\n\n点击下方「启动并连接后台服务」可直接拉起本地 API (8787) 与工作台后端 (:\(port))，或查看启动日志排查原因。",
                        showActions: true
                    )
                }
            }
        }
    }

    private func updateStatusDetail(_ text: String) {
        guard !isPageLoaded,
              let encoded = try? JSONSerialization.data(withJSONObject: text, options: [.fragmentsAllowed]),
              let literal = String(data: encoded, encoding: .utf8) else {
            return
        }
        webView.evaluateJavaScript(
            "(() => { const el = document.getElementById('siling-status-step'); if (el) el.textContent = \(literal); })();",
            completionHandler: nil
        )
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

    private func applyFragmentInPlace(_ fragment: String) {
        let clean = Self.normalizeFragment(fragment)
        guard !clean.isEmpty,
              let encoded = try? JSONSerialization.data(withJSONObject: clean, options: [.fragmentsAllowed]),
              let jsLiteral = String(data: encoded, encoding: .utf8) else {
            return
        }
        let js = """
        (() => {
          const target = \(jsLiteral);
          const same = window.location.hash === target;
          window.location.hash = target;
          if (same) {
            window.dispatchEvent(new HashChangeEvent('hashchange'));
          }
          window.dispatchEvent(new Event('focus'));
        })();
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
        updateWindowTitle(forHash: clean)
    }

    private static func normalizeFragment(_ raw: String?) -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        return trimmed.hasPrefix("#") ? trimmed : "#\(trimmed)"
    }

    private static func appendFragment(_ fragment: String, to baseURL: URL) -> URL {
        let clean = normalizeFragment(fragment)
        guard !clean.isEmpty else { return baseURL }
        let baseStr = baseURL.absoluteString.split(separator: "#", maxSplits: 1).first.map(String.init) ?? baseURL.absoluteString
        return URL(string: baseStr + clean) ?? baseURL
    }

    private func updateWindowTitle(forHash hash: String) {
        currentHash = hash
        let lower = hash.lowercased()
        if lower.contains("workspace=agents") {
            window.title = "Siling · Agent 工作台"
        } else if lower.contains("workspace=mail") {
            window.title = "Siling · 邮件"
        } else if lower.contains("workspace=personal") {
            window.title = "Siling · 个人管家"
        } else if lower.contains("section=clip") {
            window.title = "Siling · 随手剪藏"
        } else if lower.contains("section=meeting") {
            window.title = "Siling · 会议语音"
        } else if lower.contains("workspace=library") {
            window.title = "Siling · Library"
        } else {
            window.title = "Siling"
        }
    }

    // MARK: - Status HTML

    private func showStatusHTML(title: String, detail: String, showActions: Bool) {
        let escapedTitle = title
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
        let escapedDetail = detail
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: "\n", with: "<br>")
        let actionsHTML = showActions
            ? """
              <div class="actions">
                <button class="primary" onclick="window.webkit.messageHandlers.nativeWorkspace.postMessage({type:'startAndConnect'})">启动并连接后台服务</button>
                <button onclick="window.webkit.messageHandlers.nativeWorkspace.postMessage({type:'openLog'})">查看启动日志</button>
                <button onclick="window.webkit.messageHandlers.nativeWorkspace.postMessage({type:'openPreferences'})">离线应急设置…</button>
              </div>
              """
            : """
              <div class="spinner-row"><span class="spinner"></span><span id="siling-status-step">正在建立本地认证连接…</span></div>
              """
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
            background: #f5f6f8; color: #1f2328; padding: 32px; box-sizing: border-box;
          }
          @media (prefers-color-scheme: dark) {
            body { background: #14161a; color: #e6edf3; }
            .card { background: #1d2129; border-color: #2e3440; box-shadow: 0 18px 42px rgba(0,0,0,0.4); }
            p, .spinner-row { color: #9aa4b2; }
            button { background: #272d38; border-color: #3a4252; color: #e6edf3; }
            button:hover { background: #313948; }
          }
          .card {
            max-width: 460px; width: 100%; padding: 28px 30px; border-radius: 16px;
            background: #ffffff; border: 1px solid #d8dee4; line-height: 1.65;
            box-shadow: 0 14px 36px rgba(15, 23, 42, 0.08);
          }
          h2 { margin: 0 0 10px; font-size: 18px; font-weight: 600; }
          p { margin: 0; font-size: 13.5px; color: #59636e; }
          .actions { display: flex; gap: 10px; margin-top: 20px; }
          button {
            appearance: none; border: 1px solid #d0d7de; background: #f6f8fa; color: #1f2328;
            border-radius: 9px; padding: 8px 15px; font-size: 13px; font-weight: 500; cursor: pointer;
          }
          button:hover { background: #eaeef2; }
          button.primary { background: #E02424; border-color: #E02424; color: #F8F7F4; }
          button.primary:hover { background: #C81E1E; }
          .spinner-row { display: flex; align-items: center; gap: 10px; margin-top: 18px; font-size: 12.5px; color: #59636e; }
          .spinner {
            width: 14px; height: 14px; border-radius: 50%;
            border: 2px solid rgba(224,36,36,0.25); border-top-color: #E02424;
            animation: spin 0.8s linear infinite;
          }
          @keyframes spin { to { transform: rotate(360deg); } }
        </style>
        </head>
        <body>
          <div class="card">
            <h2>\(escapedTitle)</h2>
            <p>\(escapedDetail)</p>
            \(actionsHTML)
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
              let type = body["type"] as? String else {
            return
        }
        switch type {
        case "hashChanged":
            let hash = body["hash"] as? String ?? ""
            updateWindowTitle(forHash: hash)
        case "titlebarDrag":
            guard !window.styleMask.contains(.fullScreen) else { return }
            let now = ProcessInfo.processInfo.systemUptime
            if let downEvent = webView.lastLeftMouseDownEvent,
               now - webView.lastLeftMouseDownTimestamp < 0.35,
               (NSEvent.pressedMouseButtons & 1) != 0 {
                window.performDrag(with: downEvent)
            } else if let cur = NSApp.currentEvent, cur.type == .leftMouseDown || cur.type == .leftMouseDragged {
                window.performDrag(with: cur)
            }
        case "titlebarDoubleClick":
            guard !window.styleMask.contains(.fullScreen) else { return }
            window.performZoom(nil)
        case "startAndConnect":
            loadedPort = nil
            isPageLoaded = false
            loadIfNeeded(force: true, forceAutoStart: true)
        case "openPreferences":
            callbacks.onOpenPreferences()
        case "openLog":
            callbacks.onOpenLog()
        case "retry":
            reload(forceReauth: true)
        case "openInBrowser":
            openCurrentInDefaultBrowser()
        default:
            break
        }
    }

    // MARK: - WKNavigationDelegate

    private func isLocalHostURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        if ["about", "blob", "data"].contains(scheme) {
            return true
        }
        guard scheme == "http" || scheme == "https" else { return false }
        let host = (url.host ?? "").lowercased()
        return host == "127.0.0.1" || host == "localhost" || host == "::1"
    }

    private func isDownloadRequestedURL(_ url: URL) -> Bool {
        if let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
           let items = components.queryItems,
           items.contains(where: { $0.name == "download" && ($0.value == "1" || $0.value == "true") }) {
            return true
        }
        return false
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        if isLocalHostURL(url) && isDownloadRequestedURL(url) {
            decisionHandler(.download)
            return
        }
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? false
        if isLocalHostURL(url) {
            decisionHandler(.allow)
            return
        }
        // Only hijack main-frame navigations or explicit link clicks to external URLs;
        // let sandboxed email iframes load their own subframes safely.
        if isMainFrame || navigationAction.navigationType == .linkActivated {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if let http = navigationResponse.response as? HTTPURLResponse {
            if let disp = http.value(forHTTPHeaderField: "Content-Disposition")?.lowercased(),
               disp.contains("attachment") {
                decisionHandler(.download)
                return
            }
        }
        if !navigationResponse.canShowMIMEType && navigationResponse.isForMainFrame {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let url = webView.url, url.host == "127.0.0.1" else { return }
        isPageLoaded = true
        if let frag = pendingFragment, !frag.isEmpty {
            let toApply = frag
            pendingFragment = nil
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                self?.applyFragmentInPlace(toApply)
            }
        } else if let frag = url.fragment, !frag.isEmpty {
            updateWindowTitle(forHash: "#\(frag)")
        }
        if let tab = pendingSettingsTab, !tab.isEmpty {
            let toOpen = tab
            pendingSettingsTab = nil
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                self?.dispatchOpenSettingsInPlace(tab: toOpen)
            }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
        // WebKit error 102 ("Frame load interrupted") is normal when switching a response to WKDownload.
        if nsErr.domain == "WebKitErrorDomain" && nsErr.code == 102 { return }
        callbacks.onDiagnostic?("wkwebview didFail navigation: domain=\(nsErr.domain) code=\(nsErr.code) desc=\(error.localizedDescription)")
        showStatusHTML(
            title: "工作台页面加载中断",
            detail: error.localizedDescription,
            showActions: true
        )
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
        if nsErr.domain == "WebKitErrorDomain" && nsErr.code == 102 { return }
        callbacks.onDiagnostic?("wkwebview didFailProvisionalNavigation: domain=\(nsErr.domain) code=\(nsErr.code) port=\(client.config.port) desc=\(error.localizedDescription)")
        isPageLoaded = false
        showStatusHTML(
            title: "无法连接到本地工作台",
            detail: "\(error.localizedDescription)\n\n目标端口：127.0.0.1:\(client.config.port)",
            showActions: true
        )
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        callbacks.onDiagnostic?("wkwebview webContentProcessDidTerminate visible=\(window.isVisible) port=\(client.config.port)")
        isPageLoaded = false
        if window.isVisible {
            reload(forceReauth: false)
        }
    }

    // MARK: - WKUIDelegate (Popups, JS Dialogs, File Picker, Media Permissions)

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        guard let url = navigationAction.request.url else { return nil }
        if isLocalHostURL(url) {
            if isDownloadRequestedURL(url) {
                webView.startDownload(using: navigationAction.request) { [weak self] download in
                    download.delegate = self
                }
                return nil
            }
            if url.port == client.config.port && (url.path == "/" || url.path.isEmpty) {
                if let frag = url.fragment, !frag.isEmpty {
                    applyFragmentInPlace("#\(frag)")
                }
                return nil
            }
            // Local PDF / image / attachment assets opened in a new window: download via authenticated session
            // if they are protected API endpoints, or open externally for general local URLs.
            if url.path.hasPrefix("/api/") {
                webView.startDownload(using: navigationAction.request) { [weak self] download in
                    download.delegate = self
                }
                return nil
            }
        }
        NSWorkspace.shared.open(url)
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = window.title
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.beginSheetModal(for: window) { _ in
            completionHandler()
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "请确认操作"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = prompt
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { response in
            if response == .alertFirstButtonReturn {
                completionHandler(input.stringValue)
            } else {
                completionHandler(nil)
            }
        }
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { response in
            if response == .OK {
                completionHandler(panel.urls)
            } else {
                completionHandler(nil)
            }
        }
    }

    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        if origin.host == "127.0.0.1" || origin.host == "localhost" {
            decisionHandler(.grant)
        } else {
            decisionHandler(.prompt)
        }
    }

    // MARK: - WKDownloadDelegate

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let downloadsDir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Downloads", isDirectory: true)
        try? FileManager.default.createDirectory(at: downloadsDir, withIntermediateDirectories: true)
        let safeName = suggestedFilename.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "download"
            : URL(fileURLWithPath: suggestedFilename).lastPathComponent
        let dest = Self.uniqueDestinationURL(in: downloadsDir, fileName: safeName)
        downloadDestinations[ObjectIdentifier(download)] = dest
        completionHandler(dest)
    }

    func downloadDidFinish(_ download: WKDownload) {
        let key = ObjectIdentifier(download)
        if let dest = downloadDestinations.removeValue(forKey: key) {
            lastDownloadedURL = dest
            callbacks.onToast("✓ 已下载到「下载」目录：\(dest.lastPathComponent)", 3.0)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloadDestinations.removeValue(forKey: ObjectIdentifier(download))
        callbacks.onToast("下载失败：\(error.localizedDescription)", 3.2)
    }

    private static func uniqueDestinationURL(in directory: URL, fileName: String) -> URL {
        let fm = FileManager.default
        let initial = directory.appendingPathComponent(fileName)
        if !fm.fileExists(atPath: initial.path) {
            return initial
        }
        let ext = initial.pathExtension
        let stem = initial.deletingPathExtension().lastPathComponent
        for i in 1...999 {
            let candidateName = ext.isEmpty ? "\(stem) (\(i))" : "\(stem) (\(i)).\(ext)"
            let candidate = directory.appendingPathComponent(candidateName)
            if !fm.fileExists(atPath: candidate.path) {
                return candidate
            }
        }
        return directory.appendingPathComponent("\(UUID().uuidString)-\(fileName)")
    }

    // MARK: - NSWindowDelegate, Merged Titlebar Layout & Frame Persistence

    private func repositionTrafficLights() {
        guard !window.styleMask.contains(.fullScreen) else { return }
        guard let closeBtn = window.standardWindowButton(.closeButton),
              let minBtn = window.standardWindowButton(.miniaturizeButton),
              let zoomBtn = window.standardWindowButton(.zoomButton),
              let titlebarView = closeBtn.superview,
              let container = titlebarView.superview else {
            return
        }
        let barH = Self.mergedTopBarHeight
        let targetContainer = NSRect(x: 0, y: window.frame.height - barH, width: window.frame.width, height: barH)
        if abs(container.frame.origin.y - targetContainer.origin.y) > 0.5
            || abs(container.frame.height - targetContainer.height) > 0.5
            || abs(container.frame.width - targetContainer.width) > 0.5 {
            container.frame = targetContainer
        }
        let targetTitlebar = container.bounds
        if abs(titlebarView.frame.height - targetTitlebar.height) > 0.5
            || abs(titlebarView.frame.width - targetTitlebar.width) > 0.5 {
            titlebarView.frame = targetTitlebar
        }
        let btnY = round((barH - closeBtn.frame.height) / 2.0)
        let targets: [(NSButton, CGFloat)] = [(closeBtn, 14), (minBtn, 34), (zoomBtn, 54)]
        for (btn, targetX) in targets {
            if abs(btn.frame.origin.x - targetX) > 0.5 || abs(btn.frame.origin.y - btnY) > 0.5 {
                btn.setFrameOrigin(NSPoint(x: targetX, y: btnY))
            }
        }
    }

    private func syncFullscreenDataset(isFullScreen: Bool) {
        let js = isFullScreen
            ? "document.documentElement.dataset.nativeMacFullscreen='1';document.documentElement.style.setProperty('--native-mac-topbar-left-inset','14px');"
            : "delete document.documentElement.dataset.nativeMacFullscreen;document.documentElement.style.setProperty('--native-mac-topbar-left-inset','80px');"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if client.config.hibernateOnWindowClose {
            hibernateAndHide()
        } else {
            // Hide instead of tearing down WKWebView so reopening is instant and active chats/editors stay warm.
            hide()
        }
        return false
    }

    func windowDidResize(_ notification: Notification) {
        repositionTrafficLights()
        saveFrame()
    }

    func windowDidMove(_ notification: Notification) { saveFrame() }
    func windowDidBecomeKey(_ notification: Notification) { repositionTrafficLights() }
    func windowDidResignKey(_ notification: Notification) { repositionTrafficLights() }
    func windowDidUpdate(_ notification: Notification) { repositionTrafficLights() }

    func windowWillEnterFullScreen(_ notification: Notification) {
        syncFullscreenDataset(isFullScreen: true)
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        syncFullscreenDataset(isFullScreen: false)
        repositionTrafficLights()
        DispatchQueue.main.async { [weak self] in
            self?.repositionTrafficLights()
        }
    }

    private func saveFrame() {
        guard !window.styleMask.contains(.fullScreen) else { return }
        UserDefaults.standard.set(NSStringFromRect(window.frame), forKey: Self.frameDefaultsKey)
    }

    private static func savedFrame() -> NSRect? {
        guard let str = UserDefaults.standard.string(forKey: frameDefaultsKey) else { return nil }
        let rect = NSRectFromString(str)
        return rect.width >= 900 && rect.height >= 600 ? rect : nil
    }

    private static func defaultFrame() -> NSRect {
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let width = min(1480, max(960, screen.width * 0.90))
        let height = min(960, max(640, screen.height * 0.90))
        let x = screen.midX - width / 2
        let y = screen.midY - height / 2
        return NSRect(x: x, y: y, width: width, height: height)
    }

    private func positionIfOffscreen() {
        let onAnyScreen = NSScreen.screens.contains { $0.visibleFrame.intersects(window.frame) }
        if !onAnyScreen {
            window.setFrame(Self.defaultFrame(), display: true)
        }
    }
}
