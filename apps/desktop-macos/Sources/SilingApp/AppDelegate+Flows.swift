import AppKit
import ApplicationServices
import SilingCore

extension AppDelegate {
    // MARK: - Existing Quick Clip Flow (preserved intact)

    func handleHotKey(_ action: HotKeyAction) {
        switch action {
        case .clipSelection:
            captureSelectionAndSend()
        case .summonWorkbench:
            summonWorkbench()
        case .clipClipboard:
            captureClipboardNow()
        case .quickChatWithSelection:
            openQuickChatWithSelection()
        case .toggleQuickNote:
            openQuickNoteFromTrigger()
        case .toggleLauncher:
            toggleQuickLauncher(tab: .all, source: .hotkey)
        case .openClipboardHistory:
            toggleQuickLauncher(tab: .clipboard, source: .hotkey)
        case .captureScreenshot:
            startScreenshotCapture()
        case .pinClipboardImage:
            if screenshotController.isActive {
                screenshotController.triggerPinFromHotKey()
            } else {
                pinClipboardImageAction()
            }
        }
    }

    // MARK: - Visual Upstream: Low-Latency Screenshot & Snipaste-Style Pinning (F1 / F3)

    func startScreenshotCapture() {
        screenshotController.startCapture(autoDetectElements: config.screenshotAutoDetectElements)
    }

    func pinClipboardImageAction() {
        pinnedImageManager.pinLatestFromClipboard(
            fallbackItem: clipboardStore.allItems().first,
            imageURLProvider: { [weak self] item in self?.clipboardStore.imageURL(for: item) }
        )
    }

    func pinClipboardHistoryItemImage(_ item: ClipboardHistoryItem) {
        guard item.kind == .image, let url = clipboardStore.imageURL(for: item) else {
            toast.show("该图片文件已不可用", duration: 2.2)
            return
        }
        let origin = CapturedImageOrigin(
            appName: item.sourceAppName.isEmpty ? "剪贴板历史" : item.sourceAppName,
            bundleId: item.sourceBundleId
        )
        pinnedImageManager.pinImageFile(at: url, origin: origin)
    }

    func handleScreenshotFinished(_ finishAction: ScreenshotFinishAction) {
        switch finishAction {
        case .pin(let img, let rect, let origin):
            // Show pinned image first for < 3ms zero-flicker latency, then write screenshot into clipboard
            pinnedImageManager.pin(cgImage: img, atScreenRect: rect, origin: origin)
            PinnedImageManager.copyImageToPasteboard(img)
        case .askQuickChat(let img, _, let origin):
            PinnedImageManager.copyImageToPasteboard(img)
            openQuickChatWithImage(img, origin: origin)
        case .sendToClip(let img, _, let origin):
            PinnedImageManager.copyImageToPasteboard(img)
            sendImageToQuickClip(img, origin: origin)
        case .copy(let img, _):
            PinnedImageManager.copyImageToPasteboard(img)
            toast.show("✓ 截图已复制到剪贴板（按 F3 可随时贴图置顶）", duration: 2.0)
        case .save(let img, _):
            if PinnedImageManager.saveImageWithDialog(img) {
                PinnedImageManager.copyImageToPasteboard(img)
                toast.show("✓ 截图已保存并复制到剪贴板", duration: 2.0)
            }
        case .copiedColorHex(let hex):
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(hex, forType: .string)
            toast.show("✓ 已复制色值 \(hex)", duration: 1.8)
        }
    }

    func openQuickChatWithImage(_ image: CGImage, origin: CapturedImageOrigin) {
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let pngData = ScreenshotStaging.encodePNG(image) else {
                DispatchQueue.main.async {
                    self?.toast.show("截图编码失败", duration: 2.2)
                }
                return
            }
            let base64 = "data:image/png;base64," + pngData.base64EncodedString()
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.dateFormat = "HHmmss"
            let name = "screenshot-\(formatter.string(from: Date())).png"
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.quickChatController.show(
                    nearDockFrame: dockFrame,
                    returningFocusTo: nil,
                    selectionHTML: "",
                    selectionText: "",
                    sourceApp: origin.appName.isEmpty ? "框选截屏" : origin.appName,
                    sourceBundleId: origin.bundleId,
                    windowTitle: origin.windowTitle,
                    attachSelection: true,
                    imageDataBase64: base64,
                    imageName: name,
                    imageMimeType: "image/png",
                    contextKind: "screenshot"
                )
            }
        }
    }

    func sendImageToQuickClip(_ image: CGImage, origin: CapturedImageOrigin) {
        let libRoot = config.libraryRoot
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let pngData = ScreenshotStaging.encodePNG(image) else {
                DispatchQueue.main.async {
                    self?.toast.show("截图编码失败", duration: 2.2)
                }
                return
            }
            do {
                let stagedURL = try ScreenshotStaging.saveStagedPNG(pngData, libraryRoot: libRoot, prefix: "shot")
                let ref = DroppedFileRef(path: stagedURL.path)
                let sourceCtx = SourceContext(
                    appName: origin.appName.isEmpty ? "框选截屏" : "\(origin.appName) · 截屏",
                    bundleId: origin.bundleId,
                    windowTitle: origin.windowTitle
                )
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.deliverDroppedFiles([ref], sourceCtx: sourceCtx)
                    if self.dockController.isVisible {
                        self.dockController.triggerPetReaction(.jumping, cycles: 1)
                    }
                }
            } catch {
                DispatchQueue.main.async {
                    self?.toast.show("保存截图失败：\(error.localizedDescription)", duration: 2.6)
                }
            }
        }
    }

    // MARK: - Quick Launcher & Clipboard History Flow (⌥Space / ⌥A / Dock)

    func toggleQuickLauncher(tab: LauncherTab, source: LauncherTriggerSource) {
        let (frontApp, _) = SourceDetector.captureFrontmost()
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
        quickLauncherController.toggle(tab: tab, source: source, dockFrame: dockFrame, returningFocusTo: frontApp)
    }

    func openQuickLauncher(tab: LauncherTab, source: LauncherTriggerSource) {
        let (frontApp, _) = SourceDetector.captureFrontmost()
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
        quickLauncherController.show(tab: tab, source: source, dockFrame: dockFrame, returningFocusTo: frontApp)
    }

    func launchIndexedApp(_ app: IndexedApp) {
        let url = URL(fileURLWithPath: app.path)
        let openConfig = NSWorkspace.OpenConfiguration()
        openConfig.activates = true
        NSWorkspace.shared.openApplication(at: url, configuration: openConfig) { [weak self] _, error in
            if let error {
                DispatchQueue.main.async {
                    self?.toast.show("无法打开「\(app.displayName)」：\(error.localizedDescription)", duration: 2.8)
                }
            }
        }
    }

    func openSearchedFile(_ file: FileSearchResult) {
        let url = URL(fileURLWithPath: file.path)
        if !NSWorkspace.shared.open(url) {
            toast.show("无法打开文件：\(file.name)", duration: 2.5)
        }
    }

    func sendFileToQuickClipFromLauncher(_ file: FileSearchResult) {
        let ref = DroppedFileRef(path: file.path)
        let sourceCtx = SourceContext(
            appName: "快捷启动器",
            bundleId: Bundle.main.bundleIdentifier ?? "",
            windowTitle: file.parentDisplayPath
        )
        deliverDroppedFiles([ref], sourceCtx: sourceCtx)
        if dockController.isVisible {
            dockController.triggerPetReaction(.jumping, cycles: 1)
        }
    }

    func pasteClipboardHistoryItem(
        _ item: ClipboardHistoryItem,
        plainTextOnly: Bool,
        autoPaste: Bool,
        targetApp: NSRunningApplication?,
        targetWindow: NSWindow?
    ) {
        let ok = clipboardStore.writeToPasteboard(item, plainTextOnly: plainTextOnly)
        guard ok else {
            toast.show("该条剪贴板内容无法写回（文件或图片可能已被清理）", duration: 2.6)
            return
        }
        clipboardStore.markUsed(id: item.id)

        guard autoPaste else {
            toast.show(plainTextOnly ? "已复制纯文本回剪贴板" : "已复制回剪贴板", duration: 1.8)
            return
        }

        // Case 1: Cursor was inside Siling's own window (main workspace or Quick Chat)
        // Native AppKit responder paste works even without macOS Accessibility permission!
        if let targetWindow, targetWindow.isVisible {
            targetWindow.makeKeyAndOrderFront(nil)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                let handled = NSApp.sendAction(#selector(NSText.paste(_:)), to: nil, from: nil)
                if !handled && AXIsProcessTrusted() {
                    SelectionCapturer.simulateCommandV()
                }
            }
            return
        }

        // Case 2: Cursor was inside an external application
        guard AXIsProcessTrusted() else {
            hotKeyManager.ensurePermissionMonitoring()
            if !hasPromptedAccessibilityThisSession {
                hasPromptedAccessibilityThisSession = true
                promptAccessibilityIfNeeded()
            }
            toast.show("已复制回剪贴板（请先按 ⌘V）；在「系统设置 → 辅助功能」勾选 Siling 后点击即可直接贴入文本框", duration: 3.8)
            return
        }

        guard let targetApp, !targetApp.isTerminated else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                SelectionCapturer.simulateCommandV()
            }
            return
        }

        if #available(macOS 14.0, *) {
            NSApp.yieldActivation(to: targetApp)
        }
        targetApp.activate()

        // Wait until macOS actually finishes activating targetApp before posting synthetic Cmd+V
        let targetPid = targetApp.processIdentifier
        let deadline = Date().addingTimeInterval(0.45)
        func waitUntilFrontmostAndPaste() {
            let currentPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
            if currentPid == targetPid || Date() >= deadline {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.045) {
                    SelectionCapturer.simulateCommandV()
                }
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.015) {
                waitUntilFrontmostAndPaste()
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.025) {
            waitUntilFrontmostAndPaste()
        }
    }

    func sendClipboardItemToQuickClip(_ item: ClipboardHistoryItem) {
        let appName = item.sourceAppName.isEmpty ? "剪贴板历史" : item.sourceAppName
        let sourceCtx = SourceContext(appName: appName, bundleId: item.sourceBundleId)

        switch item.kind {
        case .files:
            let refs = item.filePaths.map { DroppedFileRef(path: $0) }
            deliverDroppedFiles(refs, sourceCtx: sourceCtx)
        case .image:
            if let url = clipboardStore.imageURL(for: item) {
                deliverDroppedFiles([DroppedFileRef(path: url.path)], sourceCtx: sourceCtx)
            } else {
                toast.show("图片文件已不可用，无法送入随手剪藏", duration: 2.5)
            }
        case .link, .text:
            let payload = CapturedClipPayload(
                html: item.htmlText ?? "",
                text: item.plainText,
                appName: appName,
                bundleId: item.sourceBundleId,
                windowTitle: "",
                url: item.urlString ?? ""
            )
            deliverClip(payload)
        }
    }

    func sendClipboardItemToQuickChat(_ item: ClipboardHistoryItem, targetApp: NSRunningApplication?) {
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
        let text: String
        switch item.kind {
        case .files:
            text = item.filePaths.joined(separator: "\n")
        case .image:
            if let url = clipboardStore.imageURL(for: item),
               let imgData = try? Data(contentsOf: url), !imgData.isEmpty {
                let ext = url.pathExtension.lowercased()
                let mime = ext == "jpg" || ext == "jpeg" ? "image/jpeg" : (ext == "webp" ? "image/webp" : "image/png")
                let dataUri = "data:\(mime);base64," + imgData.base64EncodedString()
                quickChatController.show(
                    nearDockFrame: dockFrame,
                    returningFocusTo: targetApp,
                    selectionHTML: "",
                    selectionText: "",
                    sourceApp: item.sourceAppName.isEmpty ? "剪贴板历史" : item.sourceAppName,
                    sourceBundleId: item.sourceBundleId,
                    windowTitle: "",
                    attachSelection: true,
                    imageDataBase64: dataUri,
                    imageName: url.lastPathComponent,
                    imageMimeType: mime,
                    contextKind: "screenshot"
                )
                return
            }
            text = item.singleLinePreview
        case .link, .text:
            text = item.plainText
        }
        quickChatController.show(
            nearDockFrame: dockFrame,
            returningFocusTo: targetApp,
            selectionHTML: item.htmlText ?? "",
            selectionText: text,
            sourceApp: item.sourceAppName.isEmpty ? "剪贴板历史" : item.sourceAppName,
            sourceBundleId: item.sourceBundleId,
            windowTitle: "",
            attachSelection: !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        )
    }

    func executeLauncherQuickAction(_ actionId: String, queryText: String, targetApp: NSRunningApplication?) {
        switch actionId {
        case "meeting-marker":
            if !queryText.isEmpty {
                submitMarkerFromDock(queryText)
            }
        case "quick-note":
            let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
            quickNoteController.show(nearDockFrame: dockFrame, returningFocusTo: targetApp, createNew: false)
        case "quick-chat":
            let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
            quickChatController.show(nearDockFrame: dockFrame, returningFocusTo: targetApp, attachSelection: false)
        case "capture-screenshot":
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                self?.startScreenshotCapture()
            }
        case "pin-clipboard":
            pinClipboardImageAction()
        case "open-agents":
            summonAgentsWorkspace()
        case "open-library":
            workspaceWindowController.switchWorkspace(fragment: "#workspace=library")
        case "open-personal":
            workspaceWindowController.switchWorkspace(fragment: "#workspace=personal")
        case "open-mail":
            summonMailWorkspace(threadId: latestUnreadMail?.threadId ?? "")
        case "open-clip":
            summonWorkbench()
        case "toggle-recording":
            toggleRecordMenuAction()
        case "open-settings":
            workspaceWindowController.openUnifiedSettings(tab: "general")
        default:
            break
        }
    }

    @discardableResult
    func clearClipboardHistoryAction() -> Int {
        let removed = clipboardStore.clear(includePinned: false)
        quickLauncherController?.reloadIfVisible()
        toast.show(removed > 0 ? "已清空 \(removed) 条非置顶剪贴板历史" : "没有可清空的非置顶剪贴板记录", duration: 2.2)
        return removed
    }

    // MARK: - Quick Chat Flow (Entry A: Dock without context, Entry C: ⌥S with selection)

    func openQuickChatFromDock() {
        let (frontApp, _) = SourceDetector.captureFrontmost()
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
        quickChatController.toggleFromDock(nearDockFrame: dockFrame, returningFocusTo: frontApp)
    }

    func openQuickNoteFromTrigger() {
        let (frontApp, _) = SourceDetector.captureFrontmost()
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil
        quickNoteController.toggle(nearDockFrame: dockFrame, returningFocusTo: frontApp)
    }

    func summonScratchpadWorkspace(pageId: String = "") {
        let fragment = ClipperConfig.scratchpadWorkspaceFragment(pageId: pageId)
        quickNoteController.hide(restoreFocus: false)
        workspaceWindowController.show(fragment: fragment)
    }

    func summonLibraryNote(target: String, docId: String = "") {
        let fragment = ClipperConfig.libraryNoteFragment(target: target, docId: docId)
        quickNoteController.hide(restoreFocus: false)
        workspaceWindowController.show(fragment: fragment)
    }

    func openQuickChatWithSelection() {
        let (frontApp, sourceCtx) = SourceDetector.captureFrontmost()
        let dockFrame = dockController.isVisible ? dockController.currentFrame : nil

        // If Quick Chat itself is already frontmost, avoid self-copying; just show/focus cleanly
        if frontApp?.bundleIdentifier == Bundle.main.bundleIdentifier {
            quickChatController.show(nearDockFrame: dockFrame, returningFocusTo: nil, attachSelection: false)
            return
        }

        guard AXIsProcessTrusted() else {
            quickChatController.show(nearDockFrame: dockFrame, returningFocusTo: frontApp, attachSelection: false)
            toast.show("已打开随心聊（授权「辅助功能」后 ⌥S 将自动带入划词）", duration: 3.0)
            return
        }

        SelectionCapturer.captureCurrentSelection(sourceMeta: sourceCtx) { [weak self] payload in
            guard let self else { return }
            let rawHTML = payload?.html ?? ""
            let rawText = payload?.text ?? ""
            let hasContent = !(payload?.isEmpty ?? true)
            self.quickChatController.show(
                nearDockFrame: dockFrame,
                returningFocusTo: frontApp,
                selectionHTML: rawHTML,
                selectionText: rawText,
                sourceApp: sourceCtx.appName,
                sourceBundleId: sourceCtx.bundleId,
                windowTitle: sourceCtx.windowTitle,
                attachSelection: hasContent
            )
        }
    }

    func summonAgentsWorkspace(sessionKey: String = "") {
        if shouldRouteToNativeWindow {
            let fragment = ClipperConfig.agentsWorkspaceFragment(sessionKey: sessionKey)
            workspaceWindowController.show(fragment: fragment)
            Task { [weak self] in await self?.client.notifyFocusAgentsTab(sessionKey: sessionKey) }
            return
        }
        let port = config.port
        Task { [weak self] in
            guard let self else { return }
            await self.client.notifyFocusAgentsTab(sessionKey: sessionKey)
            let focusedExisting = await Task.detached(priority: .userInitiated) {
                SourceDetector.focusExistingWorkspaceTab(port: port)
            }.value
            if focusedExisting { return }

            if let loginURL = self.config.discoverLoginURL() {
                let targetURL = self.config.webAgentsWorkspaceURL(loginURL: loginURL, sessionKey: sessionKey)
                _ = await MainActor.run { NSWorkspace.shared.open(targetURL) }
                return
            }
            self.toast.show("未检测到运行中的工作台（127.0.0.1:\(port)）", duration: 2.4)
        }
    }

    func captureSelectionAndSend() {
        let (_, sourceCtx) = SourceDetector.captureFrontmost()
        guard AXIsProcessTrusted() else {
            handleMissingAccessibilityPermission()
            return
        }
        SelectionCapturer.captureCurrentSelection(sourceMeta: sourceCtx) { [weak self] payload in
            guard let self else { return }
            guard var captured = payload else {
                self.toast.show("未检测到划词选区（若已复制可点悬浮栏「剪贴板」）")
                return
            }
            DispatchQueue.global(qos: .userInitiated).async {
                let url = SourceDetector.fetchBrowserURL(bundleId: captured.bundleId)
                if !url.isEmpty {
                    captured.url = url
                }
                self.deliverClip(captured)
            }
        }
    }

    func captureClipboardNow() {
        let (_, sourceCtx) = SourceDetector.captureFrontmost()
        guard var captured = SelectionCapturer.captureCurrentClipboard(sourceMeta: sourceCtx) else {
            toast.show("当前剪贴板为空")
            return
        }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            let url = SourceDetector.fetchBrowserURL(bundleId: captured.bundleId)
            if !url.isEmpty {
                captured.url = url
            }
            self.deliverClip(captured)
        }
    }

    func handleDroppedDockContent(_ content: DockDropContent) {
        let (_, sourceCtx) = SourceDetector.captureFrontmost()
        switch content {
        case .files(let refs):
            deliverDroppedFiles(refs, sourceCtx: sourceCtx)
        case .missingFiles(let paths):
            let name = URL(fileURLWithPath: paths.first ?? "").lastPathComponent
            toast.show("未找到本地文件：\(name.isEmpty ? "路径无效" : name)", duration: 2.6)
        case .text(let html, let text, let url):
            let payload = CapturedClipPayload(
                html: html,
                text: text,
                appName: sourceCtx.appName.isEmpty ? "悬浮窗拖入" : sourceCtx.appName,
                bundleId: sourceCtx.bundleId,
                windowTitle: sourceCtx.windowTitle,
                url: url
            )
            guard !payload.isEmpty else { return }
            deliverClip(payload)
        case .empty:
            break
        }
    }

    func enqueueClipOperation(_ operation: @escaping () async -> Void) {
        clipOperationLock.lock()
        let previous = lastClipOperationTask
        let next = Task { [weak self] in
            _ = self
            await previous?.value
            await operation()
        }
        lastClipOperationTask = next
        clipOperationLock.unlock()
    }

    func makeClipToastCallbacks() -> ClipToastCallbacks {
        ClipToastCallbacks(
            onSelectBasket: { [weak self] fromBasketId, targetBasketId, itemIds, completion in
                guard let self else { return }
                self.enqueueClipOperation { [weak self] in
                    guard let self else { return }
                    do {
                        let moved = try await self.client.moveClipItems(
                            fromBasketId: fromBasketId,
                            toBasketId: targetBasketId,
                            itemIds: itemIds,
                            createNew: false,
                            activateTarget: true
                        )
                        await MainActor.run {
                            self.dockController.updateClipCount(moved.movedTo.count)
                            self.panelController.notifyClipUpdated()
                        }
                        completion(.success(ClipToastActionResult(
                            basketId: moved.movedTo.id,
                            basketTitle: moved.movedTo.title,
                            count: moved.movedTo.count,
                            baskets: moved.baskets,
                            createdNew: moved.movedTo.createdNew
                        )))
                    } catch {
                        completion(.failure(error))
                    }
                }
            },
            onCreateNewBasket: { [weak self] fromBasketId, title, itemIds, completion in
                guard let self else { return }
                self.enqueueClipOperation { [weak self] in
                    guard let self else { return }
                    do {
                        let moved = try await self.client.moveClipItems(
                            fromBasketId: fromBasketId,
                            toBasketId: nil,
                            itemIds: itemIds,
                            createNew: true,
                            newTitle: title,
                            activateTarget: true
                        )
                        await MainActor.run {
                            self.dockController.updateClipCount(moved.movedTo.count)
                            self.panelController.notifyClipUpdated()
                        }
                        completion(.success(ClipToastActionResult(
                            basketId: moved.movedTo.id,
                            basketTitle: moved.movedTo.title,
                            count: moved.movedTo.count,
                            baskets: moved.baskets,
                            createdNew: moved.movedTo.createdNew
                        )))
                    } catch {
                        completion(.failure(error))
                    }
                }
            },
            onPollAutoBucket: { [weak self] itemId, completion in
                guard let self else { return }
                Task { [weak self] in
                    guard let self else { return }
                    do {
                        let status = try await self.client.fetchAutoBucketStatus(itemId: itemId)
                        if status.status?.state == "moved" {
                            await MainActor.run {
                                if let count = status.status?.basketCount {
                                    self.dockController.updateClipCount(count)
                                }
                                self.panelController.notifyClipUpdated()
                            }
                        }
                        completion(.success(status))
                    } catch {
                        completion(.failure(error))
                    }
                }
            },
            onRetryAutoBucket: { [weak self] basketId, itemId, completion in
                guard let self else { return }
                Task { [weak self] in
                    guard let self else { return }
                    do {
                        let status = try await self.client.classifyAndApplyClipItem(basketId: basketId, itemId: itemId)
                        await MainActor.run {
                            if let count = status.status?.basketCount {
                                self.dockController.updateClipCount(count)
                            }
                            self.panelController.notifyClipUpdated()
                        }
                        completion(.success(status))
                    } catch {
                        completion(.failure(error))
                    }
                }
            },
            onUndoMove: { [weak self] undoId, completion in
                guard let self else { return }
                self.enqueueClipOperation { [weak self] in
                    guard let self else { return }
                    do {
                        let snap = try await self.client.undoClipMove(undoId: undoId)
                        await MainActor.run {
                            if let activeCount = snap.baskets.first(where: { $0.id == snap.activeBasketId })?.count {
                                self.dockController.updateClipCount(activeCount)
                            }
                            self.panelController.notifyClipUpdated()
                        }
                        completion(.success(snap))
                    } catch {
                        completion(.failure(error))
                    }
                }
            },
            onOpenWorkbench: { [weak self] in
                self?.summonWorkbench()
            }
        )
    }

    func deliverDroppedFiles(_ refs: [DroppedFileRef], sourceCtx: SourceContext) {
        guard !refs.isEmpty else { return }
        let appName = sourceCtx.appName.isEmpty ? "悬浮窗拖入" : sourceCtx.appName
        enqueueClipOperation { [weak self] in
            guard let self else { return }
            do {
                let res = try await self.client.addFiles(
                    refs,
                    appName: appName,
                    bundleId: sourceCtx.bundleId,
                    windowTitle: sourceCtx.windowTitle
                )
                let msg: String
                let toastHeader: String
                if res.addedCount == 1, let first = res.items.first {
                    let loc = first.lineRange.map { " (\($0))" } ?? ""
                    msg = "✓ 已收 #\(res.count) · \(first.fileName)\(loc)"
                    toastHeader = "✓ 已剪藏 · \(first.fileName)\(loc)"
                } else if res.addedCount > 1 {
                    let firstName = res.items.first?.fileName ?? refs.first?.displayName ?? "文档"
                    msg = "✓ 已收 \(res.addedCount) 份文档（共 #\(res.count)）· \(firstName) 等"
                    toastHeader = "✓ 已剪藏 \(res.addedCount) 份文档 · \(firstName) 等"
                } else {
                    msg = res.warnings.first ?? "未找到可收集的文档内容"
                    toastHeader = msg
                }
                let warnNote = (!res.warnings.isEmpty && res.addedCount > 0) ? res.warnings[0] : nil
                let itemIds = res.items.map(\.id).filter { !$0.isEmpty }
                let resolvedBaskets: [ClipBasketSummary]
                if let direct = res.baskets, !direct.isEmpty {
                    resolvedBaskets = direct
                } else if res.addedCount > 0 && !itemIds.isEmpty {
                    resolvedBaskets = (try? await self.client.fetchClipBaskets())?.baskets ?? []
                } else {
                    resolvedBaskets = []
                }
                let basketTitle = ClipBucketPicker.resolveBasketTitle(
                    basketId: res.basketId,
                    explicitTitle: nil,
                    baskets: resolvedBaskets
                )
                await MainActor.run {
                    self.dockController.updateClipCount(res.count)
                    self.panelController.notifyClipUpdated()
                    if res.addedCount > 0 && !itemIds.isEmpty {
                        let abMode: ClipToastAutoBucketMode
                        if res.autoBucketPending == true, let firstId = itemIds.first {
                            abMode = .pending(itemId: firstId)
                        } else {
                            abMode = .disabled
                        }
                        let presentation = ClipToastPresentation(
                            headerTitle: toastHeader,
                            autoBucketHeaderTitle: "✓ 已自动分桶 · \(res.label)",
                            itemIds: itemIds,
                            currentBasketId: res.basketId,
                            currentBasketTitle: basketTitle,
                            currentBasketCount: res.count,
                            baskets: resolvedBaskets,
                            warningNote: warnNote,
                            autoBucketMode: abMode
                        )
                        self.toast.showClipBucketPicker(presentation, callbacks: self.makeClipToastCallbacks())
                    } else {
                        let warnSuffix = warnNote.map { "（\($0)）" } ?? ""
                        self.toast.show(msg + warnSuffix, duration: 2.8)
                    }
                }
            } catch DshClientError.disabled {
                await MainActor.run {
                    self.toast.show("随手剪藏当前处于关闭状态，请在工作台开启", duration: 2.4)
                }
            } catch DshClientError.apiError(let apiMsg) {
                if apiMsg.contains("未知剪藏操作") {
                    if let fallbackCount = await self.fallbackDeliverTextFiles(refs, appName: appName, sourceCtx: sourceCtx) {
                        await MainActor.run {
                            self.dockController.updateClipCount(fallbackCount.totalCount)
                            self.panelController.notifyClipUpdated()
                            self.toast.show(fallbackCount.message, duration: 2.8)
                        }
                        return
                    }
                    await MainActor.run {
                        self.toast.show("当前工作台为旧进程，请重启工作台以启用文档解析", duration: 3.0)
                    }
                    return
                }
                await MainActor.run {
                    self.dockController.triggerPetReaction(.failed)
                    self.toast.show("文档剪藏失败：\(apiMsg)", duration: 2.8)
                }
            } catch {
                let queued = CapturedClipPayload(
                    text: refs.map(\.shortLabel).joined(separator: "\n"),
                    appName: appName,
                    bundleId: sourceCtx.bundleId,
                    windowTitle: sourceCtx.windowTitle,
                    fileRefs: refs
                )
                try? self.client.enqueueOffline(queued)
                await MainActor.run {
                    self.toast.show("工作台未响应，文档引用已暂存到本地队列", duration: 2.6)
                }
            }
        }
    }

    func fallbackDeliverTextFiles(
        _ refs: [DroppedFileRef],
        appName: String,
        sourceCtx: SourceContext
    ) async -> (totalCount: Int, message: String)? {
        var added = 0
        var lastCount = 0
        var firstLabel = ""
        for ref in refs {
            guard let data = try? Data(contentsOf: URL(fileURLWithPath: ref.path)),
                  data.count <= 2 * 1024 * 1024,
                  !data.prefix(2048).contains(0),
                  let raw = String(data: data, encoding: .utf8) else {
                continue
            }
            let normalized = raw.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            let sliceText: String
            if let start = ref.lineStart, start > 0 {
                let lines = normalized.components(separatedBy: "\n")
                let clampedStart = max(1, min(start, lines.count))
                let clampedEnd = max(clampedStart, min(ref.lineEnd ?? clampedStart, lines.count))
                sliceText = lines[(clampedStart - 1)...(clampedEnd - 1)].joined(separator: "\n")
            } else {
                sliceText = String(normalized.prefix(60_000))
            }
            let header = "> 文件：`\(ref.path)\(ref.lineRangeLabel.map { ":\($0)" } ?? "")`\n\n"
            let ext = URL(fileURLWithPath: ref.path).pathExtension.lowercased()
            let body: String
            if ["md", "markdown", "txt"].contains(ext) {
                body = header + sliceText
            } else {
                body = header + "```\(ext)\n\(sliceText)\n```"
            }
            let payload = CapturedClipPayload(
                text: body,
                appName: appName,
                bundleId: sourceCtx.bundleId,
                windowTitle: ref.shortLabel,
                url: URL(fileURLWithPath: ref.path).absoluteString
            )
            if let res = try? await self.client.addClip(payload) {
                added += 1
                lastCount = res.count
                if firstLabel.isEmpty { firstLabel = ref.shortLabel }
            }
        }
        guard added > 0 else { return nil }
        let msg = added == 1
            ? "✓ 已收 #\(lastCount) · \(firstLabel)"
            : "✓ 已收 \(added) 份文本文档（共 #\(lastCount)）"
        return (lastCount, msg)
    }

    func deliverClip(_ payload: CapturedClipPayload) {
        enqueueClipOperation { [weak self] in
            guard let self else { return }
            do {
                let res = try await self.client.addClip(payload)
                let featureText = Self.formatFeatures(res.features)
                let suffix = featureText.isEmpty ? "" : " · \(featureText)"
                let plainHeaderText = "✓ 已收 #\(res.count) · \(res.label)\(suffix)"
                let interactiveHeaderText = "✓ 已剪藏 · \(res.label)\(suffix)"
                let itemIds = res.item.map { [$0.id] } ?? []
                let resolvedBaskets: [ClipBasketSummary]
                if let direct = res.baskets, !direct.isEmpty {
                    resolvedBaskets = direct
                } else if !itemIds.isEmpty {
                    resolvedBaskets = (try? await self.client.fetchClipBaskets())?.baskets ?? []
                } else {
                    resolvedBaskets = []
                }
                let basketTitle = ClipBucketPicker.resolveBasketTitle(
                    basketId: res.basketId,
                    explicitTitle: res.basketTitle,
                    baskets: resolvedBaskets
                )
                await MainActor.run {
                    self.dockController.updateClipCount(res.count)
                    self.panelController.notifyClipUpdated()
                    if !itemIds.isEmpty {
                        let abMode: ClipToastAutoBucketMode
                        if let ab = res.autoBucketed, ab.pending != true {
                            abMode = .moved(ab)
                        } else if res.autoBucketPending == true, let firstId = itemIds.first {
                            abMode = .pending(itemId: firstId)
                        } else {
                            abMode = .disabled
                        }
                        let presentation = ClipToastPresentation(
                            headerTitle: interactiveHeaderText,
                            autoBucketHeaderTitle: "✓ 已自动分桶 · \(res.label)\(suffix)",
                            itemIds: itemIds,
                            currentBasketId: res.basketId,
                            currentBasketTitle: basketTitle,
                            currentBasketCount: res.count,
                            baskets: resolvedBaskets,
                            autoBucketMode: abMode
                        )
                        self.toast.showClipBucketPicker(presentation, callbacks: self.makeClipToastCallbacks())
                    } else {
                        self.toast.show(plainHeaderText)
                    }
                }
            } catch DshClientError.disabled {
                await MainActor.run {
                    self.toast.show("随手剪藏当前处于关闭状态，请在工作台开启", duration: 2.4)
                }
            } catch {
                try? self.client.enqueueOffline(payload)
                await MainActor.run {
                    self.toast.show("工作台未响应，片段已安全暂存在本地队列", duration: 2.4)
                }
            }
        }
    }

    func summonMeetingTab() {
        if shouldRouteToNativeWindow {
            workspaceWindowController.show(fragment: ClipperConfig.meetingSectionFragment)
            Task { [weak self] in await self?.client.notifyFocusMeetingTab() }
            return
        }
        let port = config.port
        Task { [weak self] in
            guard let self else { return }
            await self.client.notifyFocusMeetingTab()
            let focusedExisting = await Task.detached(priority: .userInitiated) {
                SourceDetector.focusExistingWorkspaceTab(port: port)
            }.value
            if focusedExisting { return }

            if let loginURL = self.config.discoverLoginURL() {
                let targetURL = self.config.webMeetingSectionURL(loginURL: loginURL)
                _ = await MainActor.run { NSWorkspace.shared.open(targetURL) }
                return
            }
            self.toast.show("未检测到运行中的工作台（127.0.0.1:\(port)）", duration: 2.4)
        }
    }

    func summonWorkbench() {
        if config.openMode == "panel" {
            let (frontApp, _) = SourceDetector.captureFrontmost()
            panelController.toggle(returningFocusTo: frontApp)
            return
        }

        if shouldRouteToNativeWindow {
            workspaceWindowController.show(fragment: ClipperConfig.clipSectionFragment)
            Task { [weak self] in
                guard let self else { return }
                await self.client.notifyFocusClipTab()
                _ = await self.client.flushOfflineQueue()
            }
            return
        }

        let port = config.port
        Task { [weak self] in
            guard let self else { return }
            await self.client.notifyFocusClipTab()
            _ = await self.client.flushOfflineQueue()

            let focusedExisting = await Task.detached(priority: .userInitiated) {
                SourceDetector.focusExistingWorkspaceTab(port: port)
            }.value

            if focusedExisting { return }

            if let loginURL = self.config.discoverLoginURL() {
                let targetURL = self.config.webClipSectionURL(loginURL: loginURL)
                _ = await MainActor.run { NSWorkspace.shared.open(targetURL) }
                return
            }

            if !self.config.followDshLifecycle && self.config.autoStartWorkspace {
                if (try? await self.client.ensureWorkspaceRunning()) != nil,
                   let loginURL = self.config.discoverLoginURL() {
                    let targetURL = self.config.webClipSectionURL(loginURL: loginURL)
                    _ = await MainActor.run { NSWorkspace.shared.open(targetURL) }
                    return
                }
            }

            self.toast.show("未检测到运行中的工作台（127.0.0.1:\(port)）", duration: 2.4)
        }
    }

    static func formatFeatures(_ features: [String]) -> String {
        let map: [String: String] = ["table": "含表格", "code": "含代码", "math": "含公式"]
        return features.compactMap { map[$0] }.prefix(2).joined(separator: "/")
    }

    func promptAccessibilityIfNeeded() {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
    }

    func openAccessibilityPrivacySettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }

    func handleMissingAccessibilityPermission() {
        hotKeyManager.ensurePermissionMonitoring()
        if !hasPromptedAccessibilityThisSession {
            hasPromptedAccessibilityThisSession = true
            toast.show("请在「系统设置 → 辅助功能」勾选 Siling（勾选后自动生效；临时可先 ⌘C 再点「剪贴板」）", duration: 3.8)
            promptAccessibilityIfNeeded()
            return
        }
        showAccessibilityRepairAlert()
    }

    func showAccessibilityRepairAlert() {
        guard !isAccessibilityAlertShowing else { return }
        isAccessibilityAlertShowing = true
        defer { isAccessibilityAlertShowing = false }

        let response: NSApplication.ModalResponse = NSApp.withModalActivationKeepingBackgroundWindowsDown(
            shouldRestoreFocus: { (resp: NSApplication.ModalResponse) in
                resp != .alertFirstButtonReturn && resp != .alertSecondButtonReturn
            }
        ) {
            let alert = NSAlert()
            alert.alertStyle = .informational
            alert.messageText = "Siling 的辅助功能权限仍未生效"
            alert.informativeText = """
            当前运行路径：\(Bundle.main.bundlePath)

            如果「系统设置 → 隐私与安全性 → 辅助功能」中已看到 Siling 处于开启状态但依然弹窗，通常是旧版本或其他工作树的临时签名缓存冲突所致（直接拨动开关不会刷新签名）。

            点击「重置旧权限并打开设置」将自动清除失效记录并打开设置，随后重新开启一次 Siling 即可生效；也可直接先 ⌘C 再按 ⌥V 或点击悬浮栏「剪贴板」（免权限）。
            """
            alert.addButton(withTitle: "重置旧权限并打开设置")
            alert.addButton(withTitle: "在访达中显示应用并打开设置")
            alert.addButton(withTitle: "暂不授权（用剪贴板）")
            return alert.runModal()
        }
        switch response {
        case .alertFirstButtonReturn:
            performResetAndReauthorizeAccessibility()
        case .alertSecondButtonReturn:
            NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
            openAccessibilityPrivacySettings()
        default:
            break
        }
    }

    func performResetAndReauthorizeAccessibility() {
        let bundleId = Bundle.main.bundleIdentifier ?? "com.siling.app"
        hotKeyManager.ensurePermissionMonitoring()
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/tccutil")
            proc.arguments = ["reset", "Accessibility", bundleId]
            let pipe = Pipe()
            proc.standardOutput = pipe
            proc.standardError = pipe
            var exitCode: Int32 = -1
            do {
                try proc.run()
                proc.waitUntilExit()
                exitCode = proc.terminationStatus
            } catch {
                self?.logDiagnostic("tccutil reset failed: \(error.localizedDescription)")
            }
            let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            self?.logDiagnostic("tccutil reset Accessibility \(bundleId) status=\(exitCode) output=\(out)")

            DispatchQueue.main.async {
                guard let self else { return }
                self.hasPromptedAccessibilityThisSession = true
                self.promptAccessibilityIfNeeded()
                self.openAccessibilityPrivacySettings()
                self.toast.show("已清除旧权限缓存，请在打开的「辅助功能」中重新开启 Siling", duration: 4.0)
            }
        }
    }
}
