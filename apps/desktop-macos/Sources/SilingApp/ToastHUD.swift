import AppKit
import SilingCore

enum ClipToastAutoBucketMode: Equatable {
    case disabled
    case pending(itemId: String)
    case moved(ClipAutoBucketResult)
    case kept(reason: String)
    case error(message: String)
}

struct ClipToastPresentation {
    let headerTitle: String
    let autoBucketHeaderTitle: String?
    let itemIds: [String]
    let currentBasketId: String
    let currentBasketTitle: String
    let currentBasketCount: Int
    let baskets: [ClipBasketSummary]
    let warningNote: String?
    let autoBucketMode: ClipToastAutoBucketMode

    init(
        headerTitle: String,
        autoBucketHeaderTitle: String? = nil,
        itemIds: [String],
        currentBasketId: String,
        currentBasketTitle: String,
        currentBasketCount: Int,
        baskets: [ClipBasketSummary],
        warningNote: String? = nil,
        autoBucketMode: ClipToastAutoBucketMode = .disabled
    ) {
        self.headerTitle = headerTitle
        self.autoBucketHeaderTitle = autoBucketHeaderTitle
        self.itemIds = itemIds
        self.currentBasketId = currentBasketId
        self.currentBasketTitle = currentBasketTitle
        self.currentBasketCount = currentBasketCount
        self.baskets = baskets
        self.warningNote = warningNote
        self.autoBucketMode = autoBucketMode
    }
}

struct ClipToastActionResult {
    let basketId: String
    let basketTitle: String
    let count: Int
    let baskets: [ClipBasketSummary]
    let createdNew: Bool
}

struct ClipToastCallbacks {
    let onSelectBasket: (
        _ fromBasketId: String,
        _ targetBasketId: String,
        _ itemIds: [String],
        _ completion: @escaping (Result<ClipToastActionResult, Error>) -> Void
    ) -> Void
    let onCreateNewBasket: (
        _ fromBasketId: String,
        _ title: String,
        _ itemIds: [String],
        _ completion: @escaping (Result<ClipToastActionResult, Error>) -> Void
    ) -> Void
    let onPollAutoBucket: (
        _ itemId: String,
        _ completion: @escaping (Result<ClipAutoBucketStatusResponse, Error>) -> Void
    ) -> Void
    let onRetryAutoBucket: (
        _ basketId: String,
        _ itemId: String,
        _ completion: @escaping (Result<ClipAutoBucketStatusResponse, Error>) -> Void
    ) -> Void
    let onUndoMove: (
        _ undoId: String,
        _ completion: @escaping (Result<ClipBasketsSnapshot, Error>) -> Void
    ) -> Void
    let onOpenWorkbench: () -> Void
}

private extension NSColor {
    static let silingToastCrimson = NSColor(srgbRed: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 1.0)
    static let silingToastGreen = NSColor(srgbRed: 0.12, green: 0.66, blue: 0.36, alpha: 1.0)
}

private final class ToastPanel: NSPanel {
    var allowsKeyFocus: Bool = false

    override var canBecomeKey: Bool { allowsKeyFocus }
    override var canBecomeMain: Bool { false }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if allowsKeyFocus && handleStandardEditKeyEquivalent(event) {
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
}

private final class HoverTrackingEffectView: NSVisualEffectView {
    var onHoverChanged: ((Bool) -> Void)?
    private var hoverTrackingArea: NSTrackingArea?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = hoverTrackingArea {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        hoverTrackingArea = area
    }

    override func mouseEntered(with event: NSEvent) {
        super.mouseEntered(with: event)
        onHoverChanged?(true)
    }

    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        onHoverChanged?(false)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        effectiveAppearance.performAsCurrentDrawingAppearance {
            self.layer?.borderColor = NSColor.separatorColor.withAlphaComponent(0.38).cgColor
        }
    }
}

private final class ToastPillButton: NSButton {
    enum Style {
        case activeBucket
        case bucket
        case archivedBucket
        case newBucket
        case moreMenu
        case primaryAction
        case subtleHeader
    }

    var pillStyle: Style = .bucket {
        didSet { refreshStyle() }
    }
    override var isEnabled: Bool {
        didSet { refreshStyle() }
    }
    var horizontalPadding: CGFloat = 9
    var fixedHeight: CGFloat = 25
    var representedBucketId: String = ""

    private var isHovered = false
    private var hoverArea: NSTrackingArea?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        bezelStyle = .rounded
        isBordered = false
        wantsLayer = true
        layer?.cornerRadius = 8
        layer?.cornerCurve = .continuous
        font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        lineBreakMode = .byTruncatingTail
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override var intrinsicContentSize: NSSize {
        let base = super.intrinsicContentSize
        let w = ceil(base.width) + horizontalPadding * 2
        return NSSize(width: max(w, fixedHeight), height: fixedHeight)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = hoverArea {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        hoverArea = area
    }

    override func mouseEntered(with event: NSEvent) {
        super.mouseEntered(with: event)
        isHovered = true
        refreshStyle()
    }

    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        isHovered = false
        refreshStyle()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshStyle()
    }

    func configure(
        title: String,
        tooltip: String = "",
        style: Style,
        height: CGFloat = 25,
        horizontalPadding: CGFloat = 9,
        fontSize: CGFloat = 11.5,
        weight: NSFont.Weight = .medium
    ) {
        self.title = title
        self.toolTip = tooltip.isEmpty ? nil : tooltip
        self.fixedHeight = height
        self.horizontalPadding = horizontalPadding
        self.font = NSFont.systemFont(ofSize: fontSize, weight: weight)
        self.layer?.cornerRadius = height <= 22 ? 6.5 : 8
        self.pillStyle = style
        invalidateIntrinsicContentSize()
    }

    private func refreshStyle() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            guard let layer = self.layer else { return }
            let disabledAlpha: CGFloat = self.isEnabled ? 1.0 : 0.52
            self.alphaValue = disabledAlpha

            switch self.pillStyle {
            case .activeBucket:
                let bgAlpha: CGFloat = self.isHovered ? 0.22 : 0.16
                layer.backgroundColor = NSColor.silingToastCrimson.withAlphaComponent(bgAlpha).cgColor
                layer.borderWidth = 1.0
                layer.borderColor = NSColor.silingToastCrimson.withAlphaComponent(0.55).cgColor
                self.contentTintColor = .silingToastCrimson
                self.attributedTitle = NSAttributedString(
                    string: self.title,
                    attributes: [
                        .font: self.font ?? NSFont.systemFont(ofSize: 11.5, weight: .semibold),
                        .foregroundColor: NSColor.silingToastCrimson,
                    ]
                )
            case .bucket:
                let bgAlpha: CGFloat = self.isHovered ? 0.14 : 0.065
                layer.backgroundColor = NSColor.labelColor.withAlphaComponent(bgAlpha).cgColor
                layer.borderWidth = 0.5
                layer.borderColor = NSColor.separatorColor.withAlphaComponent(self.isHovered ? 0.55 : 0.34).cgColor
                self.attributedTitle = NSAttributedString(
                    string: self.title,
                    attributes: [
                        .font: self.font ?? NSFont.systemFont(ofSize: 11.5, weight: .medium),
                        .foregroundColor: NSColor.labelColor,
                    ]
                )
            case .archivedBucket:
                let bgAlpha: CGFloat = self.isHovered ? 0.12 : 0.045
                layer.backgroundColor = NSColor.labelColor.withAlphaComponent(bgAlpha).cgColor
                layer.borderWidth = 0.5
                layer.borderColor = NSColor.separatorColor.withAlphaComponent(0.28).cgColor
                self.attributedTitle = NSAttributedString(
                    string: self.title,
                    attributes: [
                        .font: self.font ?? NSFont.systemFont(ofSize: 11.5, weight: .regular),
                        .foregroundColor: NSColor.secondaryLabelColor,
                    ]
                )
            case .newBucket:
                let bgAlpha: CGFloat = self.isHovered ? 0.14 : 0.055
                layer.backgroundColor = NSColor.controlAccentColor.withAlphaComponent(bgAlpha).cgColor
                layer.borderWidth = 0.75
                layer.borderColor = NSColor.controlAccentColor.withAlphaComponent(self.isHovered ? 0.55 : 0.32).cgColor
                self.attributedTitle = NSAttributedString(
                    string: self.title,
                    attributes: [
                        .font: self.font ?? NSFont.systemFont(ofSize: 11.5, weight: .medium),
                        .foregroundColor: NSColor.controlAccentColor,
                    ]
                )
            case .moreMenu:
                let bgAlpha: CGFloat = self.isHovered ? 0.14 : 0.06
                layer.backgroundColor = NSColor.labelColor.withAlphaComponent(bgAlpha).cgColor
                layer.borderWidth = 0.5
                layer.borderColor = NSColor.separatorColor.withAlphaComponent(0.34).cgColor
                self.attributedTitle = NSAttributedString(
                    string: self.title,
                    attributes: [
                        .font: self.font ?? NSFont.systemFont(ofSize: 11.5, weight: .medium),
                        .foregroundColor: NSColor.secondaryLabelColor,
                    ]
                )
            case .primaryAction:
                let bgAlpha: CGFloat = self.isHovered ? 0.92 : 0.84
                layer.backgroundColor = NSColor.silingToastCrimson.withAlphaComponent(bgAlpha).cgColor
                layer.borderWidth = 0
                layer.borderColor = nil
                self.attributedTitle = NSAttributedString(
                    string: self.title,
                    attributes: [
                        .font: self.font ?? NSFont.systemFont(ofSize: 11.5, weight: .semibold),
                        .foregroundColor: NSColor.white,
                    ]
                )
            case .subtleHeader:
                let bgAlpha: CGFloat = self.isHovered ? 0.12 : 0.0
                layer.backgroundColor = NSColor.labelColor.withAlphaComponent(bgAlpha).cgColor
                layer.borderWidth = 0
                layer.borderColor = nil
                self.attributedTitle = NSAttributedString(
                    string: self.title,
                    attributes: [
                        .font: self.font ?? NSFont.systemFont(ofSize: 11, weight: .medium),
                        .foregroundColor: NSColor.secondaryLabelColor,
                    ]
                )
            }
        }
    }
}

private final class ToastFlowWrapView: NSView {
    let horizontalSpacing: CGFloat = 6
    let verticalSpacing: CGFloat = 6
    private var items: [NSView] = []

    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    func setArrangedViews(_ views: [NSView]) {
        for old in items {
            old.removeFromSuperview()
        }
        items = views
        for v in views {
            v.translatesAutoresizingMaskIntoConstraints = true
            addSubview(v)
        }
    }

    @discardableResult
    func layoutItems(forWidth maxWidth: CGFloat) -> CGFloat {
        let safeWidth = max(120, maxWidth)
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0

        for view in items {
            let ideal = view.intrinsicContentSize
            let itemW = min(max(ideal.width, 28), safeWidth)
            let itemH = max(ideal.height, 24)
            if x > 0 && x + itemW > safeWidth {
                x = 0
                y += rowHeight + verticalSpacing
                rowHeight = 0
            }
            view.frame = NSRect(x: x, y: y, width: itemW, height: itemH)
            x += itemW + horizontalSpacing
            rowHeight = max(rowHeight, itemH)
        }

        return items.isEmpty ? 0 : (y + rowHeight)
    }
}

final class ToastHUD: NSObject, NSTextFieldDelegate, NSWindowDelegate {
    private var plainPanel: NSPanel?
    private var plainLabel: NSTextField?
    private var plainDismissWork: DispatchWorkItem?

    // Interactive clip-bucket notification panel
    private var clipPanel: ToastPanel?
    private var clipEffectView: HoverTrackingEffectView?
    private var clipHeaderLabel: NSTextField?
    private var clipOpenButton: ToastPillButton?
    private var clipCloseButton: ToastPillButton?
    private var clipStatusLabel: NSTextField?
    private var clipFlowView: ToastFlowWrapView?
    private var clipNewRowContainer: NSView?
    private var clipNewField: NSTextField?
    private var clipNewConfirmBtn: ToastPillButton?
    private var clipNewCancelBtn: ToastPillButton?
    private var clipProgressBar: NSView?

    private var presentationGeneration: Int = 0
    private var clipSessionToken: Int = 0
    private var activeClipPresentation: ClipToastPresentation?
    private var activeClipCallbacks: ClipToastCallbacks?
    private var currentBasketId: String = ""
    private var currentBasketTitle: String = ""
    private var currentBaskets: [ClipBasketSummary] = []
    private var pinnedBucketOrder: [String] = []
    private var overflowBaskets: [ClipBasketSummary] = []

    private var anchorTopRight: NSPoint?
    private var isHovered = false
    private var isMenuOpen = false
    private var isCreatingNewBucket = false
    private var isMoveInFlight = false
    private var isManualBucketsExpanded = true
    private var autoBucketMode: ClipToastAutoBucketMode = .disabled
    private var autoBucketPollTimer: Timer?
    private var autoBucketPollStartedAt: CFTimeInterval = 0
    private var previousFrontApp: NSRunningApplication?
    private var previousSilingWindow: NSWindow?

    private var clipTimer: Timer?
    private var clipTotalDuration: TimeInterval = 4.8
    private var clipRemainingDuration: TimeInterval = 4.8
    private var clipLastTickTime: CFTimeInterval = 0

    private static let clipCardWidth: CGFloat = 388
    private static let clipPaddingH: CGFloat = 14
    private static let clipInitialDuration: TimeInterval = 4.8
    private static let clipAutoDoneDuration: TimeInterval = 4.2
    private static let clipAutoErrorDuration: TimeInterval = 6.0
    private static let clipAfterMoveDuration: TimeInterval = 2.5
    private static let clipAutoPollMaxWait: TimeInterval = 70.0

    private var isAutoBucketPending: Bool {
        if case .pending = autoBucketMode { return true }
        return false
    }

    private var isClipDismissPaused: Bool {
        isHovered || isMenuOpen || isCreatingNewBucket || isMoveInFlight || isAutoBucketPending
    }

    // MARK: - Public API

    func show(_ message: String, duration: TimeInterval = 1.9) {
        let work: () -> Void = { [weak self] in
            self?.presentPlain(message: message, duration: duration)
        }
        if Thread.isMainThread {
            work()
        } else {
            DispatchQueue.main.async(execute: work)
        }
    }

    func showClipBucketPicker(_ presentation: ClipToastPresentation, callbacks: ClipToastCallbacks) {
        let work: () -> Void = { [weak self] in
            self?.presentClipPicker(presentation, callbacks: callbacks)
        }
        if Thread.isMainThread {
            work()
        } else {
            DispatchQueue.main.async(execute: work)
        }
    }

    func dismissAll() {
        let work: () -> Void = { [weak self] in
            guard let self else { return }
            self.presentationGeneration += 1
            self.hidePlainImmediately()
            self.hideClipImmediately(restoreFocus: false)
        }
        if Thread.isMainThread {
            work()
        } else {
            DispatchQueue.main.async(execute: work)
        }
    }

    // MARK: - Classic Plain HUD

    private func hidePlainImmediately() {
        plainDismissWork?.cancel()
        plainDismissWork = nil
        plainPanel?.orderOut(nil)
    }

    private func presentPlain(message: String, duration: TimeInterval) {
        presentationGeneration += 1
        let gen = presentationGeneration
        plainDismissWork?.cancel()
        hideClipImmediately(restoreFocus: false)

        let hudPanel: NSPanel
        let textField: NSTextField

        if let existing = plainPanel, let existingLabel = plainLabel {
            hudPanel = existing
            textField = existingLabel
        } else {
            let p = NSPanel(
                contentRect: NSRect(x: 0, y: 0, width: 320, height: 42),
                styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            p.isFloatingPanel = true
            p.level = .statusBar
            p.backgroundColor = .clear
            p.isOpaque = false
            p.hasShadow = true
            p.ignoresMouseEvents = true
            p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]

            let effect = NSVisualEffectView(frame: p.contentView!.bounds)
            effect.autoresizingMask = [.width, .height]
            effect.material = .hudWindow
            effect.state = .active
            effect.blendingMode = .behindWindow
            effect.wantsLayer = true
            effect.layer?.cornerRadius = 11
            effect.layer?.masksToBounds = true
            effect.layer?.borderWidth = 0.5
            effect.layer?.borderColor = NSColor.separatorColor.withAlphaComponent(0.35).cgColor

            let field = NSTextField(labelWithString: "")
            field.font = NSFont.systemFont(ofSize: 13, weight: .medium)
            field.textColor = .labelColor
            field.alignment = .center
            field.lineBreakMode = .byTruncatingTail
            field.translatesAutoresizingMaskIntoConstraints = false
            effect.addSubview(field)
            NSLayoutConstraint.activate([
                field.leadingAnchor.constraint(equalTo: effect.leadingAnchor, constant: 16),
                field.trailingAnchor.constraint(equalTo: effect.trailingAnchor, constant: -16),
                field.centerYAnchor.constraint(equalTo: effect.centerYAnchor),
            ])

            p.contentView = effect
            self.plainPanel = p
            self.plainLabel = field
            hudPanel = p
            textField = field
        }

        textField.stringValue = message
        textField.sizeToFit()
        let width = min(max(textField.frame.width + 36, 180), 460)
        let height: CGFloat = 40

        let mouseLoc = NSEvent.mouseLocation
        let screen = NSScreen.screens.first(where: { NSMouseInRect(mouseLoc, $0.frame, false) }) ?? NSScreen.main
        if let visible = screen?.visibleFrame {
            let x = visible.maxX - width - 22
            let y = visible.maxY - height - 22
            hudPanel.setFrame(NSRect(x: x, y: y, width: width, height: height), display: true)
        }

        hudPanel.alphaValue = 0
        hudPanel.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.14
            hudPanel.animator().alphaValue = 1
        }

        let work = DispatchWorkItem { [weak self, weak hudPanel] in
            guard let self, let hudPanel, self.presentationGeneration == gen else { return }
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.22
                hudPanel.animator().alphaValue = 0
            }, completionHandler: { [weak self, weak hudPanel] in
                guard let self, self.presentationGeneration == gen else { return }
                hudPanel?.orderOut(nil)
            })
        }
        plainDismissWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: work)
    }

    // MARK: - Interactive Clip Bucket Toast

    private func ensureClipPanel() -> ToastPanel {
        if let existing = clipPanel {
            return existing
        }

        let p = ToastPanel(
            contentRect: NSRect(x: 0, y: 0, width: Self.clipCardWidth, height: 108),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.isFloatingPanel = true
        p.becomesKeyOnlyIfNeeded = true
        p.hidesOnDeactivate = false
        p.level = .statusBar
        p.backgroundColor = .clear
        p.isOpaque = false
        p.hasShadow = true
        p.ignoresMouseEvents = false
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        p.delegate = self

        let effect = HoverTrackingEffectView(frame: NSRect(x: 0, y: 0, width: Self.clipCardWidth, height: 108))
        effect.material = .hudWindow
        effect.state = .active
        effect.blendingMode = .behindWindow
        effect.wantsLayer = true
        effect.layer?.cornerRadius = 13
        effect.layer?.cornerCurve = .continuous
        effect.layer?.masksToBounds = true
        effect.layer?.borderWidth = 0.75
        effect.layer?.borderColor = NSColor.separatorColor.withAlphaComponent(0.38).cgColor
        effect.onHoverChanged = { [weak self] hovering in
            self?.handleClipHoverChanged(hovering)
        }

        let header = NSTextField(labelWithString: "")
        header.font = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
        header.textColor = .labelColor
        header.lineBreakMode = .byTruncatingTail
        effect.addSubview(header)

        let openBtn = ToastPillButton()
        openBtn.configure(
            title: "打开",
            tooltip: "打开随手剪藏工作台",
            style: .subtleHeader,
            height: 21,
            horizontalPadding: 7,
            fontSize: 11,
            weight: .medium
        )
        openBtn.target = self
        openBtn.action = #selector(openWorkbenchAction)
        effect.addSubview(openBtn)

        let closeBtn = ToastPillButton()
        closeBtn.configure(
            title: "×",
            tooltip: "关闭提醒",
            style: .subtleHeader,
            height: 21,
            horizontalPadding: 6,
            fontSize: 13,
            weight: .medium
        )
        closeBtn.target = self
        closeBtn.action = #selector(closeClipToastAction)
        effect.addSubview(closeBtn)

        let status = NSTextField(labelWithString: "")
        status.font = NSFont.systemFont(ofSize: 11, weight: .regular)
        status.textColor = .secondaryLabelColor
        status.lineBreakMode = .byTruncatingTail
        effect.addSubview(status)

        let flow = ToastFlowWrapView()
        effect.addSubview(flow)

        let newRow = NSView()
        newRow.isHidden = true

        let newField = NSTextField()
        newField.placeholderString = "新桶名称（回车创建，留空自动命名）"
        newField.font = NSFont.systemFont(ofSize: 11.5)
        newField.bezelStyle = .roundedBezel
        newField.focusRingType = .default
        newField.delegate = self
        newRow.addSubview(newField)

        let confirmBtn = ToastPillButton()
        confirmBtn.configure(
            title: "创建",
            tooltip: "创建新桶并将本次剪藏分入其中",
            style: .primaryAction,
            height: 24,
            horizontalPadding: 10,
            fontSize: 11.5,
            weight: .semibold
        )
        confirmBtn.target = self
        confirmBtn.action = #selector(submitNewBucketAction)
        newRow.addSubview(confirmBtn)

        let cancelBtn = ToastPillButton()
        cancelBtn.configure(
            title: "取消",
            tooltip: "取消新建（Esc）",
            style: .bucket,
            height: 24,
            horizontalPadding: 8,
            fontSize: 11.5,
            weight: .medium
        )
        cancelBtn.target = self
        cancelBtn.action = #selector(cancelNewBucketAction)
        newRow.addSubview(cancelBtn)

        effect.addSubview(newRow)

        let progress = NSView()
        progress.wantsLayer = true
        progress.layer?.backgroundColor = NSColor.silingToastCrimson.withAlphaComponent(0.55).cgColor
        effect.addSubview(progress)

        p.contentView = effect

        self.clipPanel = p
        self.clipEffectView = effect
        self.clipHeaderLabel = header
        self.clipOpenButton = openBtn
        self.clipCloseButton = closeBtn
        self.clipStatusLabel = status
        self.clipFlowView = flow
        self.clipNewRowContainer = newRow
        self.clipNewField = newField
        self.clipNewConfirmBtn = confirmBtn
        self.clipNewCancelBtn = cancelBtn
        self.clipProgressBar = progress
        return p
    }

    private func presentClipPicker(_ presentation: ClipToastPresentation, callbacks: ClipToastCallbacks) {
        presentationGeneration += 1
        clipSessionToken += 1
        hidePlainImmediately()

        let wasVisible = clipPanel?.isVisible == true
        if isCreatingNewBucket {
            closeNewBucketInput(restoreFocus: false, relayout: false)
        }

        activeClipPresentation = presentation
        activeClipCallbacks = callbacks
        currentBasketId = presentation.currentBasketId
        currentBasketTitle = ClipBucketPicker.resolveBasketTitle(
            basketId: presentation.currentBasketId,
            explicitTitle: presentation.currentBasketTitle,
            baskets: presentation.baskets
        )
        if presentation.baskets.contains(where: { $0.id == presentation.currentBasketId }) {
            currentBaskets = presentation.baskets
        } else {
            let synthetic = ClipBasketSummary(
                id: presentation.currentBasketId,
                title: currentBasketTitle,
                status: "active",
                count: presentation.currentBasketCount
            )
            currentBaskets = [synthetic] + presentation.baskets
        }
        stopAutoBucketPolling()
        pinnedBucketOrder = []
        isMoveInFlight = false
        isMenuOpen = false
        autoBucketMode = presentation.autoBucketMode
        isManualBucketsExpanded = (autoBucketMode == .disabled)

        let panel = ensureClipPanel()
        applyAutoBucketHeaderAndStatus(presentation: presentation, count: presentation.currentBasketCount)

        rebuildBucketPills()

        if !wasVisible {
            let mouseLoc = NSEvent.mouseLocation
            let screen = NSScreen.screens.first(where: { NSMouseInRect(mouseLoc, $0.frame, false) }) ?? NSScreen.main
            if let visible = screen?.visibleFrame {
                anchorTopRight = NSPoint(x: visible.maxX - 22, y: visible.maxY - 22)
            }
        }

        layoutClipCard(animateFrame: wasVisible)
        isHovered = NSMouseInRect(NSEvent.mouseLocation, panel.frame, false)

        if !wasVisible {
            panel.alphaValue = 0
            panel.orderFrontRegardless()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.14
                panel.animator().alphaValue = 1
            }
        } else {
            panel.alphaValue = 1
            panel.orderFrontRegardless()
        }

        switch autoBucketMode {
        case .pending(let itemId):
            startClipDismissTimer(duration: Self.clipAutoDoneDuration)
            startAutoBucketPolling(itemId: itemId, token: clipSessionToken)
        case .moved:
            startClipDismissTimer(duration: Self.clipAutoDoneDuration)
        case .error:
            startClipDismissTimer(duration: Self.clipAutoErrorDuration)
        case .kept:
            startClipDismissTimer(duration: Self.clipAutoDoneDuration)
        case .disabled:
            startClipDismissTimer(duration: Self.clipInitialDuration)
        }
    }

    private func formatAutoBucketReasonSuffix(method: String?, confidence: Double?, reason: String?) -> String {
        var bits: [String] = []
        if method == "rule" {
            bits.append("规则")
        } else if method == "llm" {
            if let conf = confidence, conf > 0 {
                bits.append("AI \(Int((conf * 100).rounded()))%")
            } else {
                bits.append("AI")
            }
        }
        let cleanReason = (reason ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanReason.isEmpty {
            bits.append(cleanReason)
        }
        return bits.joined(separator: " · ")
    }

    private func applyAutoBucketHeaderAndStatus(presentation: ClipToastPresentation, count: Int) {
        switch autoBucketMode {
        case .pending:
            clipHeaderLabel?.stringValue = presentation.headerTitle
            setStatusText("✦ 正在自动分桶（暂存「\(currentBasketTitle)」#\(count)）…", tone: .normal)
        case .moved(let res):
            clipHeaderLabel?.stringValue = presentation.autoBucketHeaderTitle ?? presentation.headerTitle
            let suffix = formatAutoBucketReasonSuffix(method: res.method, confidence: res.confidence, reason: res.reason)
            let destTitle = ClipBucketPicker.resolveBasketTitle(
                basketId: res.toBasketId ?? currentBasketId,
                explicitTitle: res.toBasketTitle ?? currentBasketTitle,
                baskets: currentBaskets
            )
            let destCount = res.basketCount ?? count
            let tail = suffix.isEmpty ? "" : " · \(suffix)"
            setStatusText("✦ 已自动分入「\(destTitle)」(#\(destCount))\(tail)", tone: .success)
        case .kept(let reason):
            clipHeaderLabel?.stringValue = presentation.headerTitle
            let clean = reason.trimmingCharacters(in: .whitespacesAndNewlines)
            let tail = clean.isEmpty ? "" : " · \(clean)"
            setStatusText("已留在「\(currentBasketTitle)」(#\(count))\(tail)", tone: .normal)
        case .error(let message):
            clipHeaderLabel?.stringValue = presentation.headerTitle
            let clean = message.trimmingCharacters(in: .whitespacesAndNewlines)
            let short = clean.count > 42 ? String(clean.prefix(41)) + "…" : clean
            setStatusText("⚠ 自动分桶失败：\(short)", tone: .error)
        case .disabled:
            clipHeaderLabel?.stringValue = presentation.headerTitle
            if let warn = presentation.warningNote, !warn.isEmpty {
                setStatusText("已入「\(currentBasketTitle)」(#\(count)) · \(warn)", tone: .normal)
            } else {
                setStatusText("已入「\(currentBasketTitle)」(#\(count)) · 点选切换桶，无操作保留", tone: .normal)
            }
        }
    }

    private func stopAutoBucketPolling() {
        autoBucketPollTimer?.invalidate()
        autoBucketPollTimer = nil
    }

    private func startAutoBucketPolling(itemId: String, token: Int) {
        stopAutoBucketPolling()
        autoBucketPollStartedAt = CACurrentMediaTime()
        var inFlight = false
        let timer = Timer(timeInterval: 0.85, repeats: true) { [weak self] _ in
            guard let self else { return }
            guard self.clipSessionToken == token, self.isAutoBucketPending else {
                self.stopAutoBucketPolling()
                return
            }
            if CACurrentMediaTime() - self.autoBucketPollStartedAt > Self.clipAutoPollMaxWait {
                self.stopAutoBucketPolling()
                self.autoBucketMode = .error(message: "等待超时，可点重试或改桶")
                if let p = self.activeClipPresentation {
                    self.applyAutoBucketHeaderAndStatus(presentation: p, count: p.currentBasketCount)
                }
                self.rebuildBucketPills()
                self.layoutClipCard(animateFrame: true)
                self.startClipDismissTimer(duration: Self.clipAutoErrorDuration)
                return
            }
            guard !inFlight, let cb = self.activeClipCallbacks else { return }
            inFlight = true
            cb.onPollAutoBucket(itemId) { [weak self] result in
                DispatchQueue.main.async {
                    inFlight = false
                    guard let self, self.clipSessionToken == token, self.isAutoBucketPending else { return }
                    if case .success(let res) = result, let entry = res.status, entry.state != "pending" {
                        self.applyAutoBucketStatusResponse(res, fallbackItemId: itemId)
                    }
                }
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        autoBucketPollTimer = timer
    }

    private func applyAutoBucketStatusResponse(_ res: ClipAutoBucketStatusResponse, fallbackItemId: String) {
        stopAutoBucketPolling()
        if let updatedBaskets = res.baskets, !updatedBaskets.isEmpty {
            currentBaskets = updatedBaskets
        }
        guard let entry = res.status else { return }
        guard let presentation = activeClipPresentation else { return }

        if entry.state == "moved" {
            let destId = entry.toBasketId ?? currentBasketId
            let destTitle = ClipBucketPicker.resolveBasketTitle(
                basketId: destId,
                explicitTitle: entry.toBasketTitle,
                baskets: currentBaskets
            )
            let destCount = entry.basketCount ?? currentBaskets.first(where: { $0.id == destId })?.count ?? presentation.currentBasketCount
            currentBasketId = destId
            currentBasketTitle = destTitle
            let ab = ClipAutoBucketResult(
                fromBasketId: entry.fromBasketId,
                toBasketId: destId,
                toBasketTitle: destTitle,
                basketCount: destCount,
                method: entry.method,
                confidence: entry.confidence,
                reason: entry.reason,
                undoId: entry.undoId,
                pending: false
            )
            autoBucketMode = .moved(ab)
            applyAutoBucketHeaderAndStatus(presentation: presentation, count: destCount)
            rebuildBucketPills()
            layoutClipCard(animateFrame: true)
            startClipDismissTimer(duration: Self.clipAutoDoneDuration)
        } else if entry.state == "error" {
            autoBucketMode = .error(message: entry.error ?? "模型调用失败")
            applyAutoBucketHeaderAndStatus(presentation: presentation, count: entry.basketCount ?? presentation.currentBasketCount)
            rebuildBucketPills()
            layoutClipCard(animateFrame: true)
            startClipDismissTimer(duration: Self.clipAutoErrorDuration)
        } else if entry.state == "kept" {
            let count = entry.basketCount ?? presentation.currentBasketCount
            autoBucketMode = .kept(reason: entry.reason ?? "保留原桶")
            applyAutoBucketHeaderAndStatus(presentation: presentation, count: count)
            rebuildBucketPills()
            layoutClipCard(animateFrame: true)
            startClipDismissTimer(duration: Self.clipAutoDoneDuration)
        }
    }

    private enum StatusTone {
        case normal
        case success
        case error
    }

    private func setStatusText(_ text: String, tone: StatusTone) {
        guard let label = clipStatusLabel else { return }
        label.stringValue = text
        switch tone {
        case .normal:
            label.textColor = .secondaryLabelColor
        case .success:
            label.textColor = .silingToastGreen
        case .error:
            label.textColor = .silingToastCrimson
        }
    }

    private func rebuildBucketPills() {
        guard let flow = clipFlowView else { return }

        var views: [NSView] = []

        // When auto-bucketing is enabled, default to clean compact controls instead of dumping all manual bucket pills
        if autoBucketMode != .disabled {
            if case .moved(let res) = autoBucketMode, let undoId = res.undoId, !undoId.isEmpty {
                let undoBtn = ToastPillButton()
                undoBtn.configure(
                    title: "↩ 撤销",
                    tooltip: "撤销自动分桶，将片段还原回原桶",
                    style: .activeBucket,
                    height: 25,
                    horizontalPadding: 9,
                    fontSize: 11.5,
                    weight: .semibold
                )
                undoBtn.isEnabled = !isMoveInFlight
                undoBtn.target = self
                undoBtn.action = #selector(undoAutoBucketAction)
                views.append(undoBtn)
            } else if case .error = autoBucketMode {
                let retryBtn = ToastPillButton()
                retryBtn.configure(
                    title: "✦ 重试分桶",
                    tooltip: "重新调用自动分桶模型",
                    style: .activeBucket,
                    height: 25,
                    horizontalPadding: 9,
                    fontSize: 11.5,
                    weight: .semibold
                )
                retryBtn.isEnabled = !isMoveInFlight
                retryBtn.target = self
                retryBtn.action = #selector(retryAutoBucketAction)
                views.append(retryBtn)
            } else if case .kept = autoBucketMode {
                let retryBtn = ToastPillButton()
                retryBtn.configure(
                    title: "✦ 重试分桶",
                    tooltip: "重新调用自动分桶模型",
                    style: .bucket,
                    height: 25,
                    horizontalPadding: 9,
                    fontSize: 11.5,
                    weight: .medium
                )
                retryBtn.isEnabled = !isMoveInFlight
                retryBtn.target = self
                retryBtn.action = #selector(retryAutoBucketAction)
                views.append(retryBtn)
            }

            let toggleManualBtn = ToastPillButton()
            toggleManualBtn.configure(
                title: isManualBucketsExpanded ? "收起桶列表 ▴" : "改桶 ▾",
                tooltip: isManualBucketsExpanded ? "收起手动选桶列表" : "展开手动切换目标桶",
                style: .moreMenu,
                height: 25,
                horizontalPadding: 9,
                fontSize: 11.5,
                weight: .medium
            )
            toggleManualBtn.isEnabled = !isMoveInFlight
            toggleManualBtn.target = self
            toggleManualBtn.action = #selector(toggleManualBucketsAction)
            views.append(toggleManualBtn)

            if !isManualBucketsExpanded {
                let newBtn = ToastPillButton()
                newBtn.configure(
                    title: isCreatingNewBucket ? "新桶…" : "＋ 新桶",
                    tooltip: "新建一个收集篮并将本次剪藏移入其中",
                    style: .newBucket,
                    height: 25,
                    horizontalPadding: 9,
                    fontSize: 11.5,
                    weight: .medium
                )
                newBtn.isEnabled = !isMoveInFlight
                newBtn.target = self
                newBtn.action = #selector(toggleNewBucketInputAction)
                views.append(newBtn)

                flow.setArrangedViews(views)
                return
            }
        }

        let partition = ClipBucketPicker.partition(
            baskets: currentBaskets,
            currentBasketId: currentBasketId,
            pinnedOrder: pinnedBucketOrder,
            maxInlineCount: ClipBucketPicker.defaultMaxInlineCount
        )
        pinnedBucketOrder = partition.orderedIds
        overflowBaskets = partition.overflow

        for basket in partition.inline {
            let isCurrent = basket.id == currentBasketId
            let shortTitle = ClipBucketPicker.pillTitle(for: basket, maxChars: 11)
            let btn = ToastPillButton()
            btn.representedBucketId = basket.id
            let labelPrefix = isCurrent ? "✓ " : (basket.isArchived ? "归档·" : "")
            let title = "\(labelPrefix)\(shortTitle) · \(basket.count)"
            let tooltip: String
            if isCurrent {
                tooltip = "当前所在桶：\(basket.displayTitle)（\(basket.count) 条，下次默认此桶）"
            } else if basket.isArchived {
                tooltip = "点击恢复「\(basket.displayTitle)」并移入此剪藏（设为下次默认）"
            } else {
                tooltip = "点击移入「\(basket.displayTitle)」（\(basket.count) 条，并设为下次默认）"
            }
            let style: ToastPillButton.Style = isCurrent
                ? .activeBucket
                : (basket.isArchived ? .archivedBucket : .bucket)
            btn.configure(
                title: title,
                tooltip: tooltip,
                style: style,
                height: 25,
                horizontalPadding: 9,
                fontSize: 11.5,
                weight: isCurrent ? .semibold : .medium
            )
            btn.isEnabled = !isMoveInFlight
            btn.target = self
            btn.action = #selector(selectBucketPillAction(_:))
            views.append(btn)
        }

        if !overflowBaskets.isEmpty {
            let moreBtn = ToastPillButton()
            moreBtn.configure(
                title: "更多(\(overflowBaskets.count)) ▾",
                tooltip: "查看其余 \(overflowBaskets.count) 个收集篮",
                style: .moreMenu,
                height: 25,
                horizontalPadding: 8,
                fontSize: 11.5,
                weight: .medium
            )
            moreBtn.isEnabled = !isMoveInFlight
            moreBtn.target = self
            moreBtn.action = #selector(openMoreBucketsMenuAction(_:))
            views.append(moreBtn)
        }

        let newBtn = ToastPillButton()
        newBtn.configure(
            title: isCreatingNewBucket ? "新桶…" : "＋ 新桶",
            tooltip: "新建一个收集篮并将本次剪藏移入其中",
            style: .newBucket,
            height: 25,
            horizontalPadding: 9,
            fontSize: 11.5,
            weight: .medium
        )
        newBtn.isEnabled = !isMoveInFlight
        newBtn.target = self
        newBtn.action = #selector(toggleNewBucketInputAction)
        views.append(newBtn)

        flow.setArrangedViews(views)
    }

    private func layoutClipCard(animateFrame: Bool) {
        guard let panel = clipPanel,
              let effect = clipEffectView,
              let header = clipHeaderLabel,
              let openBtn = clipOpenButton,
              let closeBtn = clipCloseButton,
              let status = clipStatusLabel,
              let flow = clipFlowView,
              let newRow = clipNewRowContainer,
              let newField = clipNewField,
              let confirmBtn = clipNewConfirmBtn,
              let cancelBtn = clipNewCancelBtn,
              let progress = clipProgressBar else {
            return
        }

        let width = Self.clipCardWidth
        let padH = Self.clipPaddingH
        let contentW = width - padH * 2

        let flowHeight = flow.layoutItems(forWidth: contentW)
        let headerH: CGFloat = 21
        let statusH: CGFloat = 16
        let newRowH: CGFloat = isCreatingNewBucket ? 28 : 0
        let topPad: CGFloat = 11
        let bottomPad: CGFloat = 12
        let gapHeaderStatus: CGFloat = 3
        let gapStatusFlow: CGFloat = 8
        let gapFlowNewRow: CGFloat = isCreatingNewBucket ? 8 : 0

        let totalHeight = topPad
            + headerH
            + gapHeaderStatus + statusH
            + gapStatusFlow + flowHeight
            + gapFlowNewRow + newRowH
            + bottomPad

        let anchor = anchorTopRight ?? {
            let visible = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
            return NSPoint(x: visible.maxX - 22, y: visible.maxY - 22)
        }()
        let targetFrame = NSRect(
            x: anchor.x - width,
            y: anchor.y - totalHeight,
            width: width,
            height: totalHeight
        )

        panel.setFrame(targetFrame, display: true)
        effect.frame = NSRect(x: 0, y: 0, width: width, height: totalHeight)

        // AppKit default view coordinates have origin at bottom-left
        var yFromTop = topPad

        let closeSize = closeBtn.intrinsicContentSize
        let openSize = openBtn.intrinsicContentSize
        let closeX = width - padH - closeSize.width
        let openX = closeX - 4 - openSize.width
        let headerY = totalHeight - yFromTop - headerH

        closeBtn.frame = NSRect(x: closeX, y: headerY, width: closeSize.width, height: headerH)
        openBtn.frame = NSRect(x: openX, y: headerY, width: openSize.width, height: headerH)
        header.frame = NSRect(x: padH, y: headerY + 1, width: max(60, openX - padH - 8), height: headerH - 1)

        yFromTop += headerH + gapHeaderStatus
        let statusY = totalHeight - yFromTop - statusH
        status.frame = NSRect(x: padH, y: statusY, width: contentW, height: statusH)

        yFromTop += statusH + gapStatusFlow
        let flowY = totalHeight - yFromTop - flowHeight
        flow.frame = NSRect(x: padH, y: flowY, width: contentW, height: flowHeight)

        if isCreatingNewBucket {
            yFromTop += flowHeight + gapFlowNewRow
            let newRowY = totalHeight - yFromTop - newRowH
            newRow.isHidden = false
            newRow.frame = NSRect(x: padH, y: newRowY, width: contentW, height: newRowH)

            let cancelW = cancelBtn.intrinsicContentSize.width
            let confirmW = confirmBtn.intrinsicContentSize.width
            let gap: CGFloat = 6
            let fieldW = max(100, contentW - confirmW - cancelW - gap * 2)
            newField.frame = NSRect(x: 0, y: 2, width: fieldW, height: 24)
            confirmBtn.frame = NSRect(x: fieldW + gap, y: 2, width: confirmW, height: 24)
            cancelBtn.frame = NSRect(x: fieldW + gap + confirmW + gap, y: 2, width: cancelW, height: 24)
        } else {
            newRow.isHidden = true
        }

        let fraction = clipTotalDuration > 0
            ? max(0, min(1, CGFloat(clipRemainingDuration / clipTotalDuration)))
            : 0
        progress.frame = NSRect(x: 0, y: 0, width: width * fraction, height: 2.5)
    }

    // MARK: - Timer & Hover Handling

    private func startClipDismissTimer(duration: TimeInterval) {
        clipTimer?.invalidate()
        clipTotalDuration = max(0.5, duration)
        clipRemainingDuration = clipTotalDuration
        clipLastTickTime = CACurrentMediaTime()
        updateProgressBarWidth()

        let timer = Timer(timeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
            self?.tickClipTimer()
        }
        RunLoop.main.add(timer, forMode: .common)
        clipTimer = timer
    }

    private func tickClipTimer() {
        let now = CACurrentMediaTime()
        let dt = max(0, min(0.25, now - clipLastTickTime))
        clipLastTickTime = now

        guard !isClipDismissPaused else { return }

        clipRemainingDuration -= dt
        updateProgressBarWidth()
        if clipRemainingDuration <= 0 {
            fadeOutClipPanel()
        }
    }

    private func updateProgressBarWidth() {
        guard let progress = clipProgressBar else { return }
        let width = Self.clipCardWidth
        let fraction = clipTotalDuration > 0
            ? max(0, min(1, CGFloat(clipRemainingDuration / clipTotalDuration)))
            : 0
        progress.frame = NSRect(x: 0, y: 0, width: width * fraction, height: 2.5)
    }

    private func handleClipHoverChanged(_ hovering: Bool) {
        isHovered = hovering
        clipLastTickTime = CACurrentMediaTime()
        if !hovering && !isClipDismissPaused && clipRemainingDuration < 1.6 {
            clipRemainingDuration = min(clipTotalDuration, 1.6)
            updateProgressBarWidth()
        }
    }

    private func fadeOutClipPanel() {
        clipTimer?.invalidate()
        clipTimer = nil
        stopAutoBucketPolling()
        if isCreatingNewBucket {
            closeNewBucketInput(restoreFocus: true, relayout: false)
        }
        guard let panel = clipPanel else { return }
        let gen = presentationGeneration
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.22
            panel.animator().alphaValue = 0
        }, completionHandler: { [weak self, weak panel] in
            guard let self, self.presentationGeneration == gen else { return }
            panel?.orderOut(nil)
            self.anchorTopRight = nil
            self.activeClipPresentation = nil
            self.activeClipCallbacks = nil
        })
    }

    private func hideClipImmediately(restoreFocus: Bool) {
        clipTimer?.invalidate()
        clipTimer = nil
        stopAutoBucketPolling()
        if isCreatingNewBucket {
            closeNewBucketInput(restoreFocus: restoreFocus, relayout: false)
        }
        clipPanel?.allowsKeyFocus = false
        clipPanel?.orderOut(nil)
        isHovered = false
        isMenuOpen = false
        isMoveInFlight = false
        anchorTopRight = nil
        activeClipPresentation = nil
        activeClipCallbacks = nil
    }

    // MARK: - Bucket Switching & New Bucket Input

    @objc private func selectBucketPillAction(_ sender: ToastPillButton) {
        let targetId = sender.representedBucketId
        guard !targetId.isEmpty else { return }
        if isCreatingNewBucket {
            closeNewBucketInput(restoreFocus: true, relayout: true)
        }
        performMoveToExistingBucket(targetId)
    }

    @objc private func openMoreBucketsMenuAction(_ sender: ToastPillButton) {
        guard !overflowBaskets.isEmpty, !isMoveInFlight else { return }
        if isCreatingNewBucket {
            closeNewBucketInput(restoreFocus: false, relayout: true)
        }
        let menu = NSMenu()
        for basket in overflowBaskets {
            let prefix = basket.isArchived ? "[归档] " : ""
            let itemTitle = "\(prefix)\(basket.displayTitle)（\(basket.count) 条）"
            let item = NSMenuItem(title: itemTitle, action: #selector(selectOverflowBucketMenuAction(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = basket.id
            if basket.id == currentBasketId {
                item.state = .on
            }
            menu.addItem(item)
        }
        isMenuOpen = true
        clipLastTickTime = CACurrentMediaTime()
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: -4), in: sender)
        isMenuOpen = false
        clipLastTickTime = CACurrentMediaTime()
        if let panel = clipPanel {
            isHovered = NSMouseInRect(NSEvent.mouseLocation, panel.frame, false)
        }
    }

    @objc private func selectOverflowBucketMenuAction(_ sender: NSMenuItem) {
        guard let targetId = sender.representedObject as? String, !targetId.isEmpty else { return }
        performMoveToExistingBucket(targetId)
    }

    @objc private func toggleNewBucketInputAction() {
        guard !isMoveInFlight else { return }
        if isCreatingNewBucket {
            closeNewBucketInput(restoreFocus: true, relayout: true)
        } else {
            openNewBucketInput()
        }
    }

    private func openNewBucketInput() {
        guard let panel = clipPanel, let field = clipNewField else { return }
        let front = NSWorkspace.shared.frontmostApplication
        if let front, front.bundleIdentifier != Bundle.main.bundleIdentifier {
            previousFrontApp = front
            previousSilingWindow = nil
        } else if let keyWin = NSApp.keyWindow, keyWin !== panel {
            previousSilingWindow = keyWin
            previousFrontApp = nil
        }

        isCreatingNewBucket = true
        field.stringValue = ""
        rebuildBucketPills()
        layoutClipCard(animateFrame: true)

        panel.allowsKeyFocus = true
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(field)
    }

    private func closeNewBucketInput(restoreFocus: Bool, relayout: Bool) {
        isCreatingNewBucket = false
        clipNewField?.stringValue = ""
        clipPanel?.allowsKeyFocus = false
        clipLastTickTime = CACurrentMediaTime()
        if relayout {
            rebuildBucketPills()
            layoutClipCard(animateFrame: true)
        }
        if restoreFocus {
            if let silingWin = previousSilingWindow, silingWin.isVisible {
                silingWin.makeKeyAndOrderFront(nil)
            } else if NSApp.isActive, let prev = previousFrontApp, !prev.isTerminated {
                if #available(macOS 14.0, *) {
                    NSApp.yieldActivation(to: prev)
                }
                prev.activate()
            }
        }
        previousFrontApp = nil
        previousSilingWindow = nil
    }

    @objc private func submitNewBucketAction() {
        guard !isMoveInFlight else { return }
        let rawTitle = (clipNewField?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        closeNewBucketInput(restoreFocus: true, relayout: true)
        performCreateNewBucket(title: rawTitle)
    }

    @objc private func cancelNewBucketAction() {
        closeNewBucketInput(restoreFocus: true, relayout: true)
        if !isClipDismissPaused && clipRemainingDuration < 2.2 {
            clipRemainingDuration = min(clipTotalDuration, 2.2)
            updateProgressBarWidth()
        }
    }

    @objc private func openWorkbenchAction() {
        let cb = activeClipCallbacks
        hideClipImmediately(restoreFocus: false)
        cb?.onOpenWorkbench()
    }

    @objc private func closeClipToastAction() {
        presentationGeneration += 1
        hideClipImmediately(restoreFocus: true)
    }

    @objc private func toggleManualBucketsAction() {
        isManualBucketsExpanded.toggle()
        rebuildBucketPills()
        layoutClipCard(animateFrame: true)
        clipLastTickTime = CACurrentMediaTime()
        if !isClipDismissPaused && clipRemainingDuration < 3.0 {
            clipRemainingDuration = min(clipTotalDuration, 3.0)
            updateProgressBarWidth()
        }
    }

    @objc private func undoAutoBucketAction() {
        guard !isMoveInFlight,
              case .moved(let res) = autoBucketMode,
              let undoId = res.undoId, !undoId.isEmpty,
              let callbacks = activeClipCallbacks else {
            return
        }
        let token = clipSessionToken
        isMoveInFlight = true
        setStatusText("正在撤销自动分桶…", tone: .normal)
        rebuildBucketPills()
        callbacks.onUndoMove(undoId) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, self.clipSessionToken == token else { return }
                self.isMoveInFlight = false
                switch result {
                case .success(let snap):
                    self.currentBaskets = snap.baskets
                    let origId = res.fromBasketId ?? snap.activeBasketId
                    self.currentBasketId = origId
                    self.currentBasketTitle = ClipBucketPicker.resolveBasketTitle(
                        basketId: origId,
                        explicitTitle: nil,
                        baskets: snap.baskets
                    )
                    let origCount = snap.baskets.first(where: { $0.id == origId })?.count ?? 0
                    self.autoBucketMode = .disabled
                    self.isManualBucketsExpanded = true
                    self.setStatusText("已撤销，还原至「\(self.currentBasketTitle)」(#\(origCount))", tone: .success)
                    self.rebuildBucketPills()
                    self.layoutClipCard(animateFrame: true)
                    self.startClipDismissTimer(duration: Self.clipAfterMoveDuration + 1.0)
                case .failure(let error):
                    self.setStatusText("撤销失败：\(error.localizedDescription)", tone: .error)
                    self.rebuildBucketPills()
                    self.startClipDismissTimer(duration: Self.clipAutoErrorDuration)
                }
            }
        }
    }

    @objc private func retryAutoBucketAction() {
        guard !isMoveInFlight,
              let presentation = activeClipPresentation,
              let itemId = presentation.itemIds.first,
              let callbacks = activeClipCallbacks else {
            return
        }
        let token = clipSessionToken
        autoBucketMode = .pending(itemId: itemId)
        setStatusText("✦ 正在重试自动分桶…", tone: .normal)
        rebuildBucketPills()
        layoutClipCard(animateFrame: true)

        callbacks.onRetryAutoBucket(currentBasketId, itemId) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, self.clipSessionToken == token else { return }
                switch result {
                case .success(let res):
                    if res.status != nil {
                        self.applyAutoBucketStatusResponse(res, fallbackItemId: itemId)
                    } else if let err = res.llmError, !err.isEmpty {
                        self.autoBucketMode = .error(message: err)
                        self.applyAutoBucketHeaderAndStatus(presentation: presentation, count: presentation.currentBasketCount)
                        self.rebuildBucketPills()
                        self.layoutClipCard(animateFrame: true)
                        self.startClipDismissTimer(duration: Self.clipAutoErrorDuration)
                    }
                case .failure(let error):
                    self.autoBucketMode = .error(message: error.localizedDescription)
                    self.applyAutoBucketHeaderAndStatus(presentation: presentation, count: presentation.currentBasketCount)
                    self.rebuildBucketPills()
                    self.layoutClipCard(animateFrame: true)
                    self.startClipDismissTimer(duration: Self.clipAutoErrorDuration)
                }
            }
        }
    }

    private func performMoveToExistingBucket(_ targetId: String) {
        guard !isMoveInFlight,
              let presentation = activeClipPresentation,
              let callbacks = activeClipCallbacks else {
            return
        }
        stopAutoBucketPolling()
        autoBucketMode = .disabled
        isManualBucketsExpanded = true
        if targetId == currentBasketId {
            setStatusText("✓ 已在「\(currentBasketTitle)」（下次默认此桶）", tone: .success)
            startClipDismissTimer(duration: Self.clipAfterMoveDuration)
            return
        }

        let targetTitle = currentBaskets.first(where: { $0.id == targetId })?.displayTitle ?? "目标桶"
        let fromId = currentBasketId
        let token = clipSessionToken
        stopAutoBucketPolling()
        autoBucketMode = .disabled
        isManualBucketsExpanded = true
        isMoveInFlight = true
        setStatusText("正在分入「\(targetTitle)」…", tone: .normal)
        rebuildBucketPills()
        layoutClipCard(animateFrame: false)

        callbacks.onSelectBasket(fromId, targetId, presentation.itemIds) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, self.clipSessionToken == token else { return }
                self.isMoveInFlight = false
                switch result {
                case .success(let moved):
                    self.currentBasketId = moved.basketId
                    self.currentBasketTitle = ClipBucketPicker.resolveBasketTitle(
                        basketId: moved.basketId,
                        explicitTitle: moved.basketTitle,
                        baskets: moved.baskets
                    )
                    self.currentBaskets = moved.baskets
                    self.setStatusText("✓ 已分入「\(self.currentBasketTitle)」(#\(moved.count)) · 下次默认此桶", tone: .success)
                    self.rebuildBucketPills()
                    self.layoutClipCard(animateFrame: true)
                    self.startClipDismissTimer(duration: Self.clipAfterMoveDuration)
                case .failure(let error):
                    self.setStatusText("分桶失败：\(error.localizedDescription)", tone: .error)
                    self.rebuildBucketPills()
                    self.layoutClipCard(animateFrame: false)
                    self.startClipDismissTimer(duration: Self.clipInitialDuration)
                }
            }
        }
    }

    private func performCreateNewBucket(title: String) {
        guard !isMoveInFlight,
              let presentation = activeClipPresentation,
              let callbacks = activeClipCallbacks else {
            return
        }
        let fromId = currentBasketId
        let token = clipSessionToken
        stopAutoBucketPolling()
        autoBucketMode = .disabled
        isManualBucketsExpanded = true
        isMoveInFlight = true
        setStatusText(title.isEmpty ? "正在新建收集篮并移入…" : "正在新建「\(title)」并移入…", tone: .normal)
        rebuildBucketPills()
        layoutClipCard(animateFrame: false)

        callbacks.onCreateNewBasket(fromId, title, presentation.itemIds) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, self.clipSessionToken == token else { return }
                self.isMoveInFlight = false
                switch result {
                case .success(let moved):
                    self.currentBasketId = moved.basketId
                    self.currentBasketTitle = ClipBucketPicker.resolveBasketTitle(
                        basketId: moved.basketId,
                        explicitTitle: moved.basketTitle,
                        baskets: moved.baskets
                    )
                    self.currentBaskets = moved.baskets
                    self.setStatusText("✓ 已新建「\(self.currentBasketTitle)」(#\(moved.count)) · 下次默认此桶", tone: .success)
                    self.rebuildBucketPills()
                    self.layoutClipCard(animateFrame: true)
                    self.startClipDismissTimer(duration: Self.clipAfterMoveDuration)
                case .failure(let error):
                    self.setStatusText("新建桶失败：\(error.localizedDescription)", tone: .error)
                    self.rebuildBucketPills()
                    self.layoutClipCard(animateFrame: false)
                    self.startClipDismissTimer(duration: Self.clipInitialDuration)
                }
            }
        }
    }

    // MARK: - NSTextFieldDelegate & NSWindowDelegate

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            submitNewBucketAction()
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            cancelNewBucketAction()
            return true
        }
        return false
    }

    func windowDidResignKey(_ notification: Notification) {
        guard isCreatingNewBucket else { return }
        closeNewBucketInput(restoreFocus: false, relayout: true)
        if let panel = clipPanel {
            isHovered = NSMouseInRect(NSEvent.mouseLocation, panel.frame, false)
        }
        if !isClipDismissPaused && clipRemainingDuration < 2.2 {
            clipRemainingDuration = min(clipTotalDuration, 2.2)
            updateProgressBarWidth()
        }
    }
}
