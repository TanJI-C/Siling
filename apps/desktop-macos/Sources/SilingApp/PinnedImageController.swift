import AppKit
import CoreGraphics
import Foundation
import SilingCore
import UniformTypeIdentifiers

/// Context metadata carried along with a screenshot or pinned image so downstream
/// Quick Chat / Quick Clip actions know which app & window it came from.
struct CapturedImageOrigin {
    let appName: String
    let bundleId: String
    let windowTitle: String

    init(appName: String = "", bundleId: String = "", windowTitle: String = "") {
        self.appName = appName
        self.bundleId = bundleId
        self.windowTitle = windowTitle
    }

    init(source: SourceContext) {
        self.appName = source.appName
        self.bundleId = source.bundleId
        self.windowTitle = source.windowTitle
    }
}

private final class PinnedImageNSPanel: NSPanel {
    var onKeyEvent: ((NSEvent) -> Bool)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func keyDown(with event: NSEvent) {
        if let onKeyEvent, onKeyEvent(event) {
            return
        }
        super.keyDown(with: event)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if let onKeyEvent, onKeyEvent(event) {
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    override func cancelOperation(_ sender: Any?) {
        let synthetic = NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: windowNumber,
            context: nil,
            characters: "\u{1B}",
            charactersIgnoringModifiers: "\u{1B}",
            isARepeat: false,
            keyCode: 53
        )
        if let synthetic, let onKeyEvent, onKeyEvent(synthetic) {
            return
        }
        super.cancelOperation(sender)
    }
}

private final class PinnedImageCanvasView: NSView {
    let cgImage: CGImage
    var onDragStart: ((NSPoint) -> Void)?
    var onDragMoved: ((NSPoint) -> Void)?
    var onDoubleClick: (() -> Void)?
    var onScrollWheel: ((NSEvent) -> Void)?
    var onMagnify: ((NSEvent) -> Void)?
    var onHoverChanged: ((Bool) -> Void)?
    var menuProvider: (() -> NSMenu)?

    private var trackingArea: NSTrackingArea?
    private var isDragging = false

    init(cgImage: CGImage, frame: NSRect) {
        self.cgImage = cgImage
        super.init(frame: frame)
        wantsLayer = true
        layer?.cornerRadius = 8
        layer?.masksToBounds = true
        layer?.contents = cgImage
        layer?.contentsGravity = .resizeAspectFill
        layer?.borderWidth = 1.0
        layer?.borderColor = NSColor.white.withAlphaComponent(0.32).cgColor
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = trackingArea {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingArea = area
    }

    override func mouseEntered(with event: NSEvent) {
        onHoverChanged?(true)
    }

    override func mouseExited(with event: NSEvent) {
        onHoverChanged?(false)
    }

    override func mouseDown(with event: NSEvent) {
        if event.clickCount == 2 {
            onDoubleClick?()
            return
        }
        isDragging = true
        onDragStart?(NSEvent.mouseLocation)
    }

    override func mouseDragged(with event: NSEvent) {
        guard isDragging else { return }
        onDragMoved?(NSEvent.mouseLocation)
    }

    override func mouseUp(with event: NSEvent) {
        isDragging = false
    }

    override func scrollWheel(with event: NSEvent) {
        onScrollWheel?(event)
    }

    override func magnify(with event: NSEvent) {
        onMagnify?(event)
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        menuProvider?()
    }
}

/// A single Snipaste-style always-on-top floating screenshot pin window.
final class PinnedImagePanelController: NSObject {
    struct Callbacks {
        let onAskQuickChat: (CGImage, CapturedImageOrigin) -> Void
        let onSendToClip: (CGImage, CapturedImageOrigin) -> Void
        let onCopy: (CGImage) -> Void
        let onSave: (CGImage) -> Void
        let onClose: (PinnedImagePanelController) -> Void
        let onToggleHideAll: () -> Void
        let onCloseAll: () -> Void
    }

    let id = UUID()
    let cgImage: CGImage
    let origin: CapturedImageOrigin
    let pinnedText: String?
    private let baseLogicalSize: CGSize
    private let callbacks: Callbacks

    private let panel: PinnedImageNSPanel
    private let containerView: NSView
    private let canvasView: PinnedImageCanvasView
    private let hoverBar: NSVisualEffectView
    private let hudPill: NSVisualEffectView
    private let hudLabel: NSTextField

    private var currentScale: CGFloat
    private var currentOpacity: CGFloat = 1.0
    private var isCollapsedToThumbnail = false
    private var preCollapseFrame: NSRect = .zero
    private var dragStartMouse: NSPoint = .zero
    private var dragStartOrigin: NSPoint = .zero
    private var hudHideWorkItem: DispatchWorkItem?

    var isVisible: Bool { panel.isVisible }

    init(
        cgImage: CGImage,
        initialScreenRect: NSRect,
        baseLogicalSize: CGSize,
        initialScale: CGFloat = 1.0,
        origin: CapturedImageOrigin,
        pinnedText: String? = nil,
        callbacks: Callbacks
    ) {
        self.cgImage = cgImage
        self.origin = origin
        self.pinnedText = pinnedText
        self.baseLogicalSize = CGSize(
            width: max(PinnedImageGeometry.minWindowEdge, baseLogicalSize.width),
            height: max(PinnedImageGeometry.minWindowEdge, baseLogicalSize.height)
        )
        self.currentScale = PinnedImageGeometry.clampScale(initialScale)
        self.callbacks = callbacks

        let style: NSWindow.StyleMask = [.borderless, .nonactivatingPanel]
        self.panel = PinnedImageNSPanel(
            contentRect: initialScreenRect,
            styleMask: style,
            backing: .buffered,
            defer: false
        )
        self.containerView = NSView(frame: NSRect(origin: .zero, size: initialScreenRect.size))
        self.canvasView = PinnedImageCanvasView(
            cgImage: cgImage,
            frame: NSRect(origin: .zero, size: initialScreenRect.size)
        )
        self.hoverBar = NSVisualEffectView()
        self.hudPill = NSVisualEffectView()
        self.hudLabel = NSTextField(labelWithString: "")

        super.init()

        configurePanel()
        configureViews()
        wireInteractions()
    }

    private func configurePanel() {
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.ignoresMouseEvents = false
    }

    private func configureViews() {
        containerView.wantsLayer = true
        containerView.layer?.backgroundColor = NSColor.clear.cgColor
        containerView.autoresizingMask = [.width, .height]

        canvasView.autoresizingMask = [.width, .height]
        containerView.addSubview(canvasView)

        // Subtle translucent hover micro-toolbar at top-right
        hoverBar.material = .hudWindow
        hoverBar.blendingMode = .withinWindow
        hoverBar.state = .active
        hoverBar.wantsLayer = true
        hoverBar.layer?.cornerRadius = 11
        hoverBar.layer?.masksToBounds = true
        hoverBar.layer?.borderWidth = 0.5
        hoverBar.layer?.borderColor = NSColor.white.withAlphaComponent(0.22).cgColor
        hoverBar.alphaValue = 0.0
        hoverBar.isHidden = true
        hoverBar.translatesAutoresizingMaskIntoConstraints = false

        let stack = NSStackView()
        stack.orientation = .horizontal
        stack.spacing = 2
        stack.edgeInsets = NSEdgeInsets(top: 2, left: 4, bottom: 2, right: 4)
        stack.translatesAutoresizingMaskIntoConstraints = false

        let btnAsk = makeMiniButton(symbol: "sparkles", tooltip: "带图问随心聊", action: #selector(askQuickChatAction), accent: true)
        let btnClip = makeMiniButton(symbol: "tray.and.arrow.down", tooltip: "送入随手剪藏", action: #selector(sendToClipAction))
        let btnCopy = makeMiniButton(symbol: "doc.on.doc", tooltip: "复制图片 (⌘C)", action: #selector(copyAction))
        let btnClose = makeMiniButton(symbol: "xmark", tooltip: "关闭贴图 (双击 / Esc)", action: #selector(closeAction))

        stack.addArrangedSubview(btnAsk)
        stack.addArrangedSubview(btnClip)
        stack.addArrangedSubview(btnCopy)
        stack.addArrangedSubview(btnClose)
        hoverBar.addSubview(stack)
        containerView.addSubview(hoverBar)

        // Transient zoom / opacity HUD pill
        hudPill.material = .hudWindow
        hudPill.blendingMode = .withinWindow
        hudPill.state = .active
        hudPill.wantsLayer = true
        hudPill.layer?.cornerRadius = 10
        hudPill.layer?.masksToBounds = true
        hudPill.alphaValue = 0.0
        hudPill.isHidden = true
        hudPill.translatesAutoresizingMaskIntoConstraints = false

        hudLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        hudLabel.textColor = .white
        hudLabel.alignment = .center
        hudLabel.translatesAutoresizingMaskIntoConstraints = false
        hudPill.addSubview(hudLabel)
        containerView.addSubview(hudPill)

        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: hoverBar.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: hoverBar.trailingAnchor),
            stack.topAnchor.constraint(equalTo: hoverBar.topAnchor),
            stack.bottomAnchor.constraint(equalTo: hoverBar.bottomAnchor),

            hoverBar.topAnchor.constraint(equalTo: containerView.topAnchor, constant: 6),
            hoverBar.trailingAnchor.constraint(equalTo: containerView.trailingAnchor, constant: -6),

            hudLabel.leadingAnchor.constraint(equalTo: hudPill.leadingAnchor, constant: 10),
            hudLabel.trailingAnchor.constraint(equalTo: hudPill.trailingAnchor, constant: -10),
            hudLabel.topAnchor.constraint(equalTo: hudPill.topAnchor, constant: 4),
            hudLabel.bottomAnchor.constraint(equalTo: hudPill.bottomAnchor, constant: -4),

            hudPill.centerXAnchor.constraint(equalTo: containerView.centerXAnchor),
            hudPill.bottomAnchor.constraint(equalTo: containerView.bottomAnchor, constant: -8),
        ])

        panel.contentView = containerView
    }

    private func makeMiniButton(symbol: String, tooltip: String, action: Selector, accent: Bool = false) -> NSButton {
        let btn = NSButton(frame: NSRect(x: 0, y: 0, width: 22, height: 20))
        btn.bezelStyle = .regularSquare
        btn.isBordered = false
        btn.target = self
        btn.action = action
        btn.toolTip = tooltip
        let cfg = NSImage.SymbolConfiguration(pointSize: 11, weight: .medium)
        btn.image = NSImage(systemSymbolName: symbol, accessibilityDescription: tooltip)?.withSymbolConfiguration(cfg)
        btn.contentTintColor = accent
            ? NSColor(srgbRed: 1.0, green: 0.42, blue: 0.42, alpha: 1.0)
            : NSColor.white.withAlphaComponent(0.92)
        btn.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            btn.widthAnchor.constraint(equalToConstant: 22),
            btn.heightAnchor.constraint(equalToConstant: 20),
        ])
        return btn
    }

    private func wireInteractions() {
        canvasView.onDragStart = { [weak self] mouse in
            guard let self else { return }
            self.dragStartMouse = mouse
            self.dragStartOrigin = self.panel.frame.origin
            self.panel.makeKeyAndOrderFront(nil)
        }
        canvasView.onDragMoved = { [weak self] mouse in
            guard let self else { return }
            let dx = mouse.x - self.dragStartMouse.x
            let dy = mouse.y - self.dragStartMouse.y
            self.panel.setFrameOrigin(NSPoint(x: round(self.dragStartOrigin.x + dx), y: round(self.dragStartOrigin.y + dy)))
        }
        canvasView.onDoubleClick = { [weak self] in
            self?.closeAction()
        }
        canvasView.onScrollWheel = { [weak self] event in
            self?.handleScrollWheel(event)
        }
        canvasView.onMagnify = { [weak self] event in
            self?.handleMagnify(event)
        }
        canvasView.onHoverChanged = { [weak self] hovered in
            self?.setHoverBarVisible(hovered)
        }
        canvasView.menuProvider = { [weak self] in
            self?.buildContextMenu() ?? NSMenu()
        }
        panel.onKeyEvent = { [weak self] event in
            self?.handleKeyDown(event) ?? false
        }
    }

    func show() {
        panel.orderFrontRegardless()
    }

    func hide() {
        panel.orderOut(nil)
    }

    func close() {
        hudHideWorkItem?.cancel()
        panel.orderOut(nil)
        panel.close()
    }

    private func setHoverBarVisible(_ visible: Bool) {
        let shouldShow = visible && !isCollapsedToThumbnail && panel.frame.width >= 115 && panel.frame.height >= 42
        if shouldShow {
            hoverBar.isHidden = false
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.12
                hoverBar.animator().alphaValue = 1.0
            }
        } else {
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.12
                hoverBar.animator().alphaValue = 0.0
            }, completionHandler: { [weak self] in
                guard let self, self.hoverBar.alphaValue < 0.05 else { return }
                self.hoverBar.isHidden = true
            })
        }
    }

    private func showTransientHUD(_ text: String) {
        hudHideWorkItem?.cancel()
        hudLabel.stringValue = text
        hudPill.isHidden = false
        hudPill.alphaValue = 1.0
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.2
                self.hudPill.animator().alphaValue = 0.0
            }, completionHandler: { [weak self] in
                guard let self, self.hudPill.alphaValue < 0.05 else { return }
                self.hudPill.isHidden = true
            })
        }
        hudHideWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.85, execute: work)
    }

    private func applyScale(_ nextScale: CGFloat, anchor: CGPoint? = nil) {
        if isCollapsedToThumbnail {
            isCollapsedToThumbnail = false
            canvasView.layer?.contentsGravity = .resizeAspectFill
        }
        let clamped = PinnedImageGeometry.clampScale(nextScale)
        currentScale = clamped
        let nextFrame = PinnedImageGeometry.scaledFrame(
            currentFrame: panel.frame,
            baseSize: baseLogicalSize,
            nextScale: clamped,
            anchorPoint: anchor
        )
        panel.setFrame(nextFrame, display: true)
        showTransientHUD("\(Int(round(clamped * 100)))%")
    }

    private func applyOpacity(_ nextOpacity: CGFloat) {
        let clamped = PinnedImageGeometry.clampOpacity(nextOpacity)
        currentOpacity = clamped
        panel.alphaValue = clamped
        showTransientHUD("透明度 \(Int(round(clamped * 100)))%")
    }

    private func toggleThumbnailCollapse() {
        if isCollapsedToThumbnail {
            isCollapsedToThumbnail = false
            canvasView.layer?.contentsGravity = .resizeAspectFill
            let restoreFrame = preCollapseFrame.width >= PinnedImageGeometry.minWindowEdge
                ? preCollapseFrame
                : PinnedImageGeometry.scaledFrame(
                    currentFrame: panel.frame,
                    baseSize: baseLogicalSize,
                    nextScale: currentScale
                )
            panel.setFrame(restoreFrame, display: true, animate: true)
            showTransientHUD("\(Int(round(currentScale * 100)))%")
        } else {
            preCollapseFrame = panel.frame
            isCollapsedToThumbnail = true
            setHoverBarVisible(false)
            canvasView.layer?.contentsGravity = .resizeAspectFill
            let thumbSize: CGFloat = 68
            let cur = panel.frame
            let target = NSRect(
                x: round(cur.minX),
                y: round(cur.maxY - thumbSize),
                width: thumbSize,
                height: thumbSize
            )
            panel.setFrame(target, display: true, animate: true)
        }
    }

    private func handleScrollWheel(_ event: NSEvent) {
        let dy = event.hasPreciseScrollingDeltas ? event.scrollingDeltaY : event.scrollingDeltaY * 6.0
        guard abs(dy) > 0.05 else { return }

        if event.modifierFlags.contains(.option) {
            let deltaOpacity = (dy > 0 ? 1.0 : -1.0) * min(0.12, max(0.03, abs(dy) * 0.004))
            applyOpacity(currentOpacity + deltaOpacity)
            return
        }

        let factorStep = min(0.18, max(0.025, abs(dy) * 0.0045))
        let factor = dy > 0 ? (1.0 + factorStep) : (1.0 / (1.0 + factorStep))
        applyScale(currentScale * factor, anchor: NSEvent.mouseLocation)
    }

    private func handleMagnify(_ event: NSEvent) {
        let factor = max(0.7, min(1.3, 1.0 + event.magnification))
        applyScale(currentScale * factor, anchor: NSEvent.mouseLocation)
    }

    private func handleKeyDown(_ event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if event.keyCode == 53 && mods.isEmpty { // Esc
            closeAction()
            return true
        }
        if mods == .command {
            switch event.charactersIgnoringModifiers?.lowercased() {
            case "c":
                copyAction()
                return true
            case "s":
                saveAction()
                return true
            case "w":
                closeAction()
                return true
            case "0":
                resetScaleAndOpacityAction()
                return true
            case "=", "+":
                applyScale(currentScale * 1.15)
                return true
            case "-":
                applyScale(currentScale / 1.15)
                return true
            default:
                break
            }
        }
        return false
    }

    private func buildContextMenu() -> NSMenu {
        let menu = NSMenu(title: "贴图操作")

        let askItem = NSMenuItem(title: "✦ 带图问随心聊", action: #selector(askQuickChatAction), keyEquivalent: "")
        askItem.target = self
        menu.addItem(askItem)

        let clipItem = NSMenuItem(title: "📥 送入随手剪藏", action: #selector(sendToClipAction), keyEquivalent: "")
        clipItem.target = self
        menu.addItem(clipItem)

        menu.addItem(.separator())

        let copyItem = NSMenuItem(title: "复制图片", action: #selector(copyAction), keyEquivalent: "c")
        copyItem.target = self
        menu.addItem(copyItem)

        if pinnedText != nil {
            let copyTextItem = NSMenuItem(title: "复制原文本", action: #selector(copyPinnedTextAction), keyEquivalent: "")
            copyTextItem.target = self
            menu.addItem(copyTextItem)
        }

        let saveItem = NSMenuItem(title: "保存为 PNG…", action: #selector(saveAction), keyEquivalent: "s")
        saveItem.target = self
        menu.addItem(saveItem)

        menu.addItem(.separator())

        let resetItem = NSMenuItem(title: "还原原始大小与透明度", action: #selector(resetScaleAndOpacityAction), keyEquivalent: "0")
        resetItem.target = self
        menu.addItem(resetItem)

        let collapseItem = NSMenuItem(
            title: isCollapsedToThumbnail ? "展开贴图" : "折叠为缩略图",
            action: #selector(toggleCollapseAction),
            keyEquivalent: ""
        )
        collapseItem.target = self
        menu.addItem(collapseItem)

        let opacityRoot = NSMenuItem(title: "透明度（⌥ + 滚轮微调）", action: nil, keyEquivalent: "")
        let opacityMenu = NSMenu(title: "透明度")
        for pct in [100, 85, 65, 45, 25] {
            let item = NSMenuItem(title: "\(pct)%", action: #selector(selectOpacityPreset(_:)), keyEquivalent: "")
            item.target = self
            item.tag = pct
            item.state = abs(Int(round(currentOpacity * 100)) - pct) <= 4 ? .on : .off
            opacityMenu.addItem(item)
        }
        opacityRoot.submenu = opacityMenu
        menu.addItem(opacityRoot)

        menu.addItem(.separator())

        let closeItem = NSMenuItem(title: "关闭此贴图（双击 / Esc）", action: #selector(closeAction), keyEquivalent: "")
        closeItem.target = self
        menu.addItem(closeItem)

        let hideAllItem = NSMenuItem(title: "隐藏全部贴图", action: #selector(toggleHideAllAction), keyEquivalent: "")
        hideAllItem.target = self
        menu.addItem(hideAllItem)

        let closeAllItem = NSMenuItem(title: "关闭全部贴图", action: #selector(closeAllAction), keyEquivalent: "")
        closeAllItem.target = self
        menu.addItem(closeAllItem)

        return menu
    }

    @objc private func askQuickChatAction() {
        callbacks.onAskQuickChat(cgImage, origin)
    }

    @objc private func sendToClipAction() {
        callbacks.onSendToClip(cgImage, origin)
    }

    @objc private func copyAction() {
        callbacks.onCopy(cgImage)
        showTransientHUD("已复制")
    }

    @objc private func copyPinnedTextAction() {
        guard let text = pinnedText, !text.isEmpty else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(text, forType: .string)
        showTransientHUD("已复制文本")
    }

    @objc private func saveAction() {
        callbacks.onSave(cgImage)
    }

    @objc private func resetScaleAndOpacityAction() {
        currentOpacity = 1.0
        panel.alphaValue = 1.0
        applyScale(1.0)
    }

    @objc private func toggleCollapseAction() {
        toggleThumbnailCollapse()
    }

    @objc private func selectOpacityPreset(_ sender: NSMenuItem) {
        applyOpacity(CGFloat(sender.tag) / 100.0)
    }

    @objc private func closeAction() {
        callbacks.onClose(self)
    }

    @objc private func toggleHideAllAction() {
        callbacks.onToggleHideAll()
    }

    @objc private func closeAllAction() {
        callbacks.onCloseAll()
    }
}

/// Manages all live always-on-top pinned windows and decoupled clipboard pinning (`F3`).
final class PinnedImageManager {
    struct Callbacks {
        let onAskQuickChat: (CGImage, CapturedImageOrigin) -> Void
        let onSendToClip: (CGImage, CapturedImageOrigin) -> Void
        let onToast: (String, TimeInterval) -> Void
    }

    private let callbacks: Callbacks
    private var controllers: [PinnedImagePanelController] = []
    private var pinsHidden = false

    var activeCount: Int { controllers.count }
    var isHidden: Bool { pinsHidden }

    init(callbacks: Callbacks) {
        self.callbacks = callbacks
    }

    /// Instantly pins `cgImage` at the exact screen rect where it was captured (sub-3ms, zero flicker).
    @discardableResult
    func pin(
        cgImage: CGImage,
        atScreenRect screenRect: NSRect,
        origin: CapturedImageOrigin
    ) -> PinnedImagePanelController {
        if pinsHidden {
            setAllHidden(false)
        }
        let controller = PinnedImagePanelController(
            cgImage: cgImage,
            initialScreenRect: screenRect,
            baseLogicalSize: screenRect.size,
            initialScale: 1.0,
            origin: origin,
            callbacks: makeControllerCallbacks()
        )
        controllers.append(controller)
        controller.show()
        return controller
    }

    /// Pins an image centered near the current mouse cursor, fitted smoothly inside the active display.
    @discardableResult
    func pinCenteredNearCursor(
        cgImage: CGImage,
        logicalSize: CGSize? = nil,
        origin: CapturedImageOrigin,
        pinnedText: String? = nil
    ) -> PinnedImagePanelController {
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) ?? NSScreen.main
        let scaleFactor = screen?.backingScaleFactor ?? 2.0
        let baseSize = logicalSize ?? CGSize(
            width: CGFloat(cgImage.width) / scaleFactor,
            height: CGFloat(cgImage.height) / scaleFactor
        )
        let vis = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let placed = PinnedImageGeometry.initialFrameForImageSize(baseSize, near: mouse, in: vis)
        if pinsHidden {
            setAllHidden(false)
        }
        let controller = PinnedImagePanelController(
            cgImage: cgImage,
            initialScreenRect: placed.frame,
            baseLogicalSize: baseSize,
            initialScale: placed.scale,
            origin: origin,
            pinnedText: pinnedText,
            callbacks: makeControllerCallbacks()
        )
        controllers.append(controller)
        controller.show()
        return controller
    }

    /// Decoupled Snipaste `F3` action: strictly pins the latest item on the clipboard
    /// (image data / image file URL first, then copied text rendered as a crisp Retina card;
    /// falls back to the single latest entry in Siling's clipboard history only if system pasteboard is empty).
    func pinLatestFromClipboard(
        fallbackItem: ClipboardHistoryItem? = nil,
        imageURLProvider: ((ClipboardHistoryItem) -> URL?)? = nil
    ) {
        let pb = NSPasteboard.general
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) ?? NSScreen.main
        let scaleFactor = screen?.backingScaleFactor ?? 2.0

        // 1. Live system clipboard: image (PNG / TIFF / image file URL)
        if let (cgImage, logicalSize) = Self.readImageFromPasteboard(pb) {
            pinCenteredNearCursor(
                cgImage: cgImage,
                logicalSize: logicalSize,
                origin: CapturedImageOrigin(appName: "剪贴板贴图")
            )
            return
        }

        // 2. Live system clipboard: latest text snippet -> crisp Retina floating card
        if let rawText = pb.string(forType: .string) {
            let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty,
               let card = PinnedTextCardRenderer.render(text: trimmed, backingScale: scaleFactor) {
                pinCenteredNearCursor(
                    cgImage: card.cgImage,
                    logicalSize: card.logicalSize,
                    origin: CapturedImageOrigin(appName: "剪贴板文本"),
                    pinnedText: trimmed
                )
                return
            }
        }

        // 3. Only if system pasteboard itself has no pin-able image/text, inspect the single latest clipboard history item
        if let latest = fallbackItem {
            let origin = CapturedImageOrigin(
                appName: latest.sourceAppName.isEmpty ? "剪贴板历史" : latest.sourceAppName,
                bundleId: latest.sourceBundleId
            )
            switch latest.kind {
            case .image:
                if let url = imageURLProvider?(latest) {
                    pinImageFile(at: url, origin: origin)
                    return
                }
            case .text, .link:
                let trimmed = latest.plainText.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty,
                   let card = PinnedTextCardRenderer.render(text: trimmed, backingScale: scaleFactor) {
                    pinCenteredNearCursor(
                        cgImage: card.cgImage,
                        logicalSize: card.logicalSize,
                        origin: origin,
                        pinnedText: trimmed
                    )
                    return
                }
            case .files:
                if let firstPath = latest.filePaths.first {
                    let url = URL(fileURLWithPath: firstPath)
                    let ext = url.pathExtension.lowercased()
                    if ["png", "jpg", "jpeg", "webp", "gif", "tiff", "tif", "heic", "bmp"].contains(ext) {
                        pinImageFile(at: url, origin: origin)
                        return
                    }
                }
            }
        }

        callbacks.onToast("剪贴板里暂无可贴图内容（复制图片或文字，或 F1 截屏后按 F3 即可贴图）", 2.6)
    }

    func pinImageFile(at url: URL, origin: CapturedImageOrigin) {
        guard let nsImage = NSImage(contentsOf: url),
              let cgImage = nsImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            callbacks.onToast("无法读取图片文件", 2.0)
            return
        }
        let screenScale = NSScreen.main?.backingScaleFactor ?? 2.0
        let logical = CGSize(
            width: CGFloat(cgImage.width) / screenScale,
            height: CGFloat(cgImage.height) / screenScale
        )
        pinCenteredNearCursor(cgImage: cgImage, logicalSize: logical, origin: origin)
    }

    func toggleHideAll() {
        guard !controllers.isEmpty else { return }
        setAllHidden(!pinsHidden)
    }

    func setAllHidden(_ hidden: Bool) {
        pinsHidden = hidden
        for ctrl in controllers {
            if hidden {
                ctrl.hide()
            } else {
                ctrl.show()
            }
        }
    }

    func closeAll() {
        let all = controllers
        controllers.removeAll()
        pinsHidden = false
        for ctrl in all {
            ctrl.close()
        }
    }

    static func copyImageToPasteboard(_ image: CGImage) {
        let pb = NSPasteboard.general
        pb.clearContents()
        let scale = NSScreen.main?.backingScaleFactor ?? 2.0
        let logicalSize = NSSize(
            width: CGFloat(image.width) / scale,
            height: CGFloat(image.height) / scale
        )
        let nsImage = NSImage(cgImage: image, size: logicalSize)
        pb.writeObjects([nsImage])
        if let png = ScreenshotStaging.encodePNG(image) {
            pb.setData(png, forType: .png)
        }
    }

    @discardableResult
    static func saveImageWithDialog(_ image: CGImage) -> Bool {
        guard let png = ScreenshotStaging.encodePNG(image) else { return false }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.png]
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        panel.nameFieldStringValue = "Siling-Shot-\(formatter.string(from: Date())).png"
        panel.canCreateDirectories = true
        panel.level = .modalPanel
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .moveToActiveSpace]
        let chosenURL: URL? = NSApp.withModalActivationKeepingBackgroundWindowsDown {
            panel.runModal() == .OK ? panel.url : nil
        }
        if let dest = chosenURL {
            do {
                try png.write(to: dest, options: .atomic)
                return true
            } catch {
                return false
            }
        }
        return false
    }

    private func makeControllerCallbacks() -> PinnedImagePanelController.Callbacks {
        PinnedImagePanelController.Callbacks(
            onAskQuickChat: { [weak self] image, origin in
                self?.callbacks.onAskQuickChat(image, origin)
            },
            onSendToClip: { [weak self] image, origin in
                self?.callbacks.onSendToClip(image, origin)
            },
            onCopy: { image in
                Self.copyImageToPasteboard(image)
            },
            onSave: { image in
                Self.saveImageWithDialog(image)
            },
            onClose: { [weak self] target in
                self?.remove(target)
            },
            onToggleHideAll: { [weak self] in
                self?.toggleHideAll()
            },
            onCloseAll: { [weak self] in
                self?.closeAll()
            }
        )
    }

    private func remove(_ controller: PinnedImagePanelController) {
        controller.close()
        controllers.removeAll { $0.id == controller.id }
    }

    private static func readImageFromPasteboard(_ pb: NSPasteboard) -> (CGImage, CGSize)? {
        let screenScale = NSScreen.main?.backingScaleFactor ?? 2.0
        if let pngData = pb.data(forType: .png),
           let src = CGImageSourceCreateWithData(pngData as CFData, nil),
           let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) {
            let nsImg = NSImage(data: pngData)
            let logical: CGSize
            if let s = nsImg?.size, s.width >= 8, s.height >= 8,
               abs(s.width - CGFloat(cg.width)) > 2 || s.width <= 1200 {
                // Respect DPI metadata if present, else infer Retina 1x/2x cleanly
                let inferredW = s.width == CGFloat(cg.width) && screenScale > 1.0 && cg.width > 640
                    ? CGFloat(cg.width) / screenScale
                    : s.width
                let inferredH = s.height == CGFloat(cg.height) && screenScale > 1.0 && cg.width > 640
                    ? CGFloat(cg.height) / screenScale
                    : s.height
                logical = CGSize(width: inferredW, height: inferredH)
            } else {
                logical = CGSize(width: CGFloat(cg.width) / screenScale, height: CGFloat(cg.height) / screenScale)
            }
            return (cg, logical)
        }

        if let tiff = pb.data(forType: .tiff),
           let rep = NSBitmapImageRep(data: tiff),
           let cg = rep.cgImage {
            let logical = rep.size.width >= 8 && rep.size.height >= 8
                ? rep.size
                : CGSize(width: CGFloat(cg.width) / screenScale, height: CGFloat(cg.height) / screenScale)
            return (cg, logical)
        }

        if let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL],
           let first = urls.first {
            let ext = first.pathExtension.lowercased()
            if ["png", "jpg", "jpeg", "webp", "gif", "tiff", "tif", "heic", "bmp"].contains(ext),
               let nsImg = NSImage(contentsOf: first),
               let cg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) {
                let logical = CGSize(width: CGFloat(cg.width) / screenScale, height: CGFloat(cg.height) / screenScale)
                return (cg, logical)
            }
        }
        return nil
    }
}
