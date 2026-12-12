import AppKit
import QuartzCore
import SilingCore

private extension NSColor {
    static let restPopupRose = NSColor(srgbRed: 0.94, green: 0.34, blue: 0.44, alpha: 1.0)
    static let restPopupTeal = NSColor(srgbRed: 0.12, green: 0.72, blue: 0.56, alpha: 1.0)
    static let restPopupEmerald = NSColor(srgbRed: 0.14, green: 0.72, blue: 0.42, alpha: 1.0)
    static let restPopupAmber = NSColor(srgbRed: 0.92, green: 0.58, blue: 0.16, alpha: 1.0)
}

private final class RestBreakPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class RestBreakCardSurfaceView: NSView {
    let effectView = NSVisualEffectView()
    let contentView = NSView()
    private let tintOverlay = NSView()
    private let borderLayer = CAShapeLayer()
    private let specularLayer = CAShapeLayer()

    let cornerRadius: CGFloat = 22.0
    var accentColor: NSColor = .restPopupRose {
        didSet { updateChrome() }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.masksToBounds = false
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.24
        layer?.shadowRadius = 24
        layer?.shadowOffset = CGSize(width: 0, height: -8)

        effectView.material = .hudWindow
        effectView.blendingMode = .behindWindow
        effectView.state = .active
        effectView.wantsLayer = true
        effectView.layer?.cornerRadius = cornerRadius
        effectView.layer?.cornerCurve = .continuous
        effectView.layer?.masksToBounds = true
        effectView.translatesAutoresizingMaskIntoConstraints = false
        addSubview(effectView)

        tintOverlay.wantsLayer = true
        tintOverlay.translatesAutoresizingMaskIntoConstraints = false
        effectView.addSubview(tintOverlay)

        contentView.wantsLayer = true
        contentView.layer?.backgroundColor = NSColor.clear.cgColor
        contentView.translatesAutoresizingMaskIntoConstraints = false
        effectView.addSubview(contentView)

        borderLayer.fillColor = nil
        borderLayer.lineWidth = 1.25
        effectView.layer?.addSublayer(borderLayer)

        specularLayer.fillColor = nil
        specularLayer.lineWidth = 0.75
        effectView.layer?.addSublayer(specularLayer)

        NSLayoutConstraint.activate([
            effectView.leadingAnchor.constraint(equalTo: leadingAnchor),
            effectView.trailingAnchor.constraint(equalTo: trailingAnchor),
            effectView.topAnchor.constraint(equalTo: topAnchor),
            effectView.bottomAnchor.constraint(equalTo: bottomAnchor),

            tintOverlay.leadingAnchor.constraint(equalTo: effectView.leadingAnchor),
            tintOverlay.trailingAnchor.constraint(equalTo: effectView.trailingAnchor),
            tintOverlay.topAnchor.constraint(equalTo: effectView.topAnchor),
            tintOverlay.bottomAnchor.constraint(equalTo: effectView.bottomAnchor),

            contentView.leadingAnchor.constraint(equalTo: effectView.leadingAnchor),
            contentView.trailingAnchor.constraint(equalTo: effectView.trailingAnchor),
            contentView.topAnchor.constraint(equalTo: effectView.topAnchor),
            contentView.bottomAnchor.constraint(equalTo: effectView.bottomAnchor),
        ])

        updateChrome()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func layout() {
        super.layout()
        let rect = effectView.bounds
        let outerPath = CGPath(
            roundedRect: rect.insetBy(dx: 0.65, dy: 0.65),
            cornerWidth: cornerRadius,
            cornerHeight: cornerRadius,
            transform: nil
        )
        borderLayer.frame = rect
        borderLayer.path = outerPath

        let innerPath = CGPath(
            roundedRect: rect.insetBy(dx: 1.6, dy: 1.6),
            cornerWidth: max(4, cornerRadius - 1.2),
            cornerHeight: max(4, cornerRadius - 1.2),
            transform: nil
        )
        specularLayer.frame = rect
        specularLayer.path = innerPath

        layer?.shadowPath = CGPath(
            roundedRect: bounds,
            cornerWidth: cornerRadius,
            cornerHeight: cornerRadius,
            transform: nil
        )
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateChrome()
    }

    private func updateChrome() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let isDark = self.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            self.tintOverlay.layer?.backgroundColor = self.accentColor
                .withAlphaComponent(isDark ? 0.065 : 0.045)
                .cgColor
            self.borderLayer.strokeColor = self.accentColor
                .withAlphaComponent(isDark ? 0.50 : 0.42)
                .cgColor
            self.specularLayer.strokeColor = NSColor.white
                .withAlphaComponent(isDark ? 0.14 : 0.34)
                .cgColor
        }
    }
}

private final class RestBreakProgressBar: NSView {
    var progress: CGFloat = 0.0 {
        didSet {
            let clamped = max(0, min(1, progress))
            if abs(clamped - oldValue) > 0.002 {
                needsDisplay = true
            }
        }
    }
    var accentColor: NSColor = .restPopupRose {
        didSet { needsDisplay = true }
    }
    var isPausedVisual: Bool = false {
        didSet {
            if oldValue != isPausedVisual { needsDisplay = true }
        }
    }

    override var isOpaque: Bool { false }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        let trackRect = bounds
        guard trackRect.width > 4, trackRect.height > 2 else { return }
        let r = trackRect.height * 0.5

        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let trackPath = CGPath(roundedRect: trackRect, cornerWidth: r, cornerHeight: r, transform: nil)
        ctx.saveGState()
        ctx.addPath(trackPath)
        ctx.setFillColor(NSColor.labelColor.withAlphaComponent(isDark ? 0.14 : 0.09).cgColor)
        ctx.fillPath()

        let fillRatio = max(0.0, min(1.0, progress))
        if fillRatio > 0.004 {
            let fillW = max(trackRect.height, trackRect.width * fillRatio)
            let fillRect = CGRect(x: trackRect.minX, y: trackRect.minY, width: fillW, height: trackRect.height)
            ctx.addPath(trackPath)
            ctx.clip()

            let alpha: CGFloat = isPausedVisual ? 0.45 : 0.94
            let startColor = accentColor.blended(withFraction: 0.20, of: .white) ?? accentColor
            let colors = [
                startColor.withAlphaComponent(alpha).cgColor,
                accentColor.withAlphaComponent(alpha).cgColor,
            ] as CFArray
            if let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1]) {
                let fillPath = CGPath(roundedRect: fillRect, cornerWidth: r, cornerHeight: r, transform: nil)
                ctx.addPath(fillPath)
                ctx.clip()
                ctx.drawLinearGradient(
                    gradient,
                    start: CGPoint(x: fillRect.minX, y: fillRect.midY),
                    end: CGPoint(x: fillRect.maxX, y: fillRect.midY),
                    options: []
                )
            }
        }
        ctx.restoreGState()
    }
}

private final class RestBreakPillButton: NSButton {
    enum Style {
        case ghost
        case softAccent(NSColor)
        case solidAccent(NSColor)
        case iconClose
    }

    var pillStyle: Style = .ghost {
        didSet { refreshStyle() }
    }
    var horizontalPadding: CGFloat = 10
    var fixedHeight: CGFloat = 28
    var iconSymbolName: String? = nil
    var iconSymbolSize: CGFloat = 11.5

    private var isHovered = false
    private var hoverArea: NSTrackingArea?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        bezelStyle = .rounded
        isBordered = false
        wantsLayer = true
        layer?.cornerRadius = 9
        layer?.cornerCurve = .continuous
        imagePosition = .imageLeading
        imageHugsTitle = true
        font = NSFont.systemFont(ofSize: 12, weight: .medium)
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override var intrinsicContentSize: NSSize {
        if case .iconClose = pillStyle {
            return NSSize(width: fixedHeight, height: fixedHeight)
        }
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
        symbol: String? = nil,
        symbolSize: CGFloat = 11.5,
        tooltip: String = "",
        style: Style,
        height: CGFloat = 28,
        horizontalPadding: CGFloat = 10,
        font: NSFont? = nil
    ) {
        self.title = title
        self.iconSymbolName = symbol
        self.iconSymbolSize = symbolSize
        self.toolTip = tooltip.isEmpty ? nil : tooltip
        self.fixedHeight = height
        self.horizontalPadding = horizontalPadding
        if let font {
            self.font = font
        }
        if let symbol, let img = NSImage(systemSymbolName: symbol, accessibilityDescription: title.isEmpty ? tooltip : title) {
            let cfg = NSImage.SymbolConfiguration(pointSize: symbolSize, weight: .semibold)
            let configured = img.withSymbolConfiguration(cfg) ?? img
            configured.isTemplate = true
            self.image = configured
            self.imagePosition = title.isEmpty ? .imageOnly : .imageLeading
        } else {
            self.image = nil
            self.imagePosition = .noImage
        }
        self.layer?.cornerRadius = (height <= 24) ? 7.5 : 10
        self.pillStyle = style
        invalidateIntrinsicContentSize()
    }

    private func refreshStyle() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            guard let layer = self.layer else { return }
            let activeFont = self.font ?? NSFont.systemFont(ofSize: 12, weight: .medium)
            let isDark = self.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua

            switch self.pillStyle {
            case .ghost:
                let bgAlpha: CGFloat = self.isHovered ? (isDark ? 0.16 : 0.11) : (isDark ? 0.08 : 0.055)
                layer.backgroundColor = NSColor.labelColor.withAlphaComponent(bgAlpha).cgColor
                layer.borderWidth = 0.6
                layer.borderColor = NSColor.separatorColor.withAlphaComponent(self.isHovered ? 0.55 : 0.30).cgColor
                self.contentTintColor = .labelColor
                self.attributedTitle = NSAttributedString(
                    string: self.title,
                    attributes: [.font: activeFont, .foregroundColor: NSColor.labelColor]
                )

            case .softAccent(let tint):
                let bgAlpha: CGFloat = self.isHovered ? 0.24 : 0.15
                layer.backgroundColor = tint.withAlphaComponent(bgAlpha).cgColor
                layer.borderWidth = 0.9
                layer.borderColor = tint.withAlphaComponent(self.isHovered ? 0.65 : 0.42).cgColor
                self.contentTintColor = tint
                self.attributedTitle = NSAttributedString(
                    string: self.title,
                    attributes: [.font: activeFont, .foregroundColor: tint]
                )

            case .solidAccent(let tint):
                let bg = self.isHovered ? (tint.blended(withFraction: 0.12, of: .white) ?? tint) : tint
                layer.backgroundColor = bg.cgColor
                layer.borderWidth = 0
                layer.borderColor = nil
                self.contentTintColor = .white
                self.attributedTitle = NSAttributedString(
                    string: self.title,
                    attributes: [.font: activeFont, .foregroundColor: NSColor.white]
                )

            case .iconClose:
                layer.cornerRadius = self.fixedHeight * 0.5
                let bgAlpha: CGFloat = self.isHovered ? 0.16 : 0.07
                layer.backgroundColor = NSColor.labelColor.withAlphaComponent(bgAlpha).cgColor
                layer.borderWidth = 0
                layer.borderColor = nil
                self.contentTintColor = self.isHovered ? .labelColor : .secondaryLabelColor
                self.attributedTitle = NSAttributedString(string: "")
            }
        }
    }
}

/// Centered always-on-top frosted-glass break reminder popup (no full-screen backdrop so surrounding
/// desktop windows remain clickable). Appears directly beneath the pet's boots once she lands at center stage.
final class RestBreakPopupController: NSObject {
    static let cardSize = CGSize(width: 416, height: 290)

    struct Presentation {
        let actionLabel: String
        let workIntervalMinutes: Int
        let message: String
        let style: PetRestReminderStyle
        let actionChoice: PetCenterStageActionChoice
        let tone: PetStatusTone
        let totalSeconds: TimeInterval
        let remainingSeconds: TimeInterval
        let isPreview: Bool
    }

    struct Callbacks {
        let onSelectDurationMinutes: (Int) -> Void
        let onExtendOneMinute: () -> Void
        let onTogglePause: () -> Void
        let onSnooze: (Int) -> Void
        let onFinishOrSkip: () -> Void
    }

    private let callbacks: Callbacks
    private let panel: RestBreakPanel
    private let hostView = NSView()
    private let cardSurface = RestBreakCardSurfaceView()
    private let shadowPad: CGFloat = 24.0

    // Header
    private let headerRow = NSStackView()
    private let badgeContainer = NSView()
    private let badgeDot = NSView()
    private let badgeLabel = NSTextField(labelWithString: "")
    private let focusMetaLabel = NSTextField(labelWithString: "")
    private let closeBtn = RestBreakPillButton()

    // Dialogue + Hero Countdown + Progress
    private let messageLabel = NSTextField(wrappingLabelWithString: "")
    private let countdownLabel = NSTextField(labelWithString: "05:00")
    private let guidanceLabel = NSTextField(labelWithString: "")
    private let progressBar = RestBreakProgressBar()

    // Live rest duration presets
    private let durationRow = NSStackView()
    private let durationPrefixLabel = NSTextField(labelWithString: "本次休息")
    private var durationPresetBtns: [(minutes: Int, button: RestBreakPillButton)] = []
    private let extendOneMinBtn = RestBreakPillButton()

    // Bottom action controls
    private let actionsRow = NSStackView()
    private let pauseBtn = RestBreakPillButton()
    private let snoozeBtn = RestBreakPillButton()
    private let finishBtn = RestBreakPillButton()

    private var currentStyle: PetRestReminderStyle = .tsundere
    private var currentActionChoice: PetCenterStageActionChoice = .standard(.waving)
    private var currentAccent: NSColor = .restPopupRose
    private var lastRenderedSecond: Int = -1
    private var lastRenderedCompleted: Bool = false
    private var lastRenderedPaused: Bool = false
    private var lastRenderedTotalMinutes: Int = -1
    private var visibilityToken: Int = 0

    var isVisible: Bool { panel.isVisible }
    var windowNumber: Int { panel.windowNumber }
    var cardFrameOnScreen: CGRect {
        panel.frame.insetBy(dx: shadowPad, dy: shadowPad)
    }

    init(callbacks: Callbacks) {
        self.callbacks = callbacks
        let initFrame = NSRect(
            x: 0,
            y: 0,
            width: Self.cardSize.width + shadowPad * 2,
            height: Self.cardSize.height + shadowPad * 2
        )
        self.panel = RestBreakPanel(
            contentRect: initFrame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        super.init()

        panel.isFloatingPanel = true
        panel.level = .statusBar
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.isMovableByWindowBackground = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

        hostView.frame = NSRect(origin: .zero, size: initFrame.size)
        hostView.wantsLayer = true
        hostView.layer?.backgroundColor = NSColor.clear.cgColor
        panel.contentView = hostView

        buildUI()
    }

    private func buildUI() {
        cardSurface.translatesAutoresizingMaskIntoConstraints = false
        hostView.addSubview(cardSurface)
        NSLayoutConstraint.activate([
            cardSurface.leadingAnchor.constraint(equalTo: hostView.leadingAnchor, constant: shadowPad),
            cardSurface.trailingAnchor.constraint(equalTo: hostView.trailingAnchor, constant: -shadowPad),
            cardSurface.topAnchor.constraint(equalTo: hostView.topAnchor, constant: shadowPad),
            cardSurface.bottomAnchor.constraint(equalTo: hostView.bottomAnchor, constant: -shadowPad),
        ])

        let content = cardSurface.contentView

        let rootStack = NSStackView()
        rootStack.orientation = .vertical
        rootStack.alignment = .centerX
        rootStack.spacing = 0
        rootStack.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(rootStack)

        NSLayoutConstraint.activate([
            rootStack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 20),
            rootStack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -20),
            rootStack.topAnchor.constraint(equalTo: content.topAnchor, constant: 18),
            rootStack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -16),
        ])

        // 1. Header row: status pill + continuous focus meta + subtle close button
        headerRow.orientation = .horizontal
        headerRow.alignment = .centerY
        headerRow.spacing = 8
        headerRow.translatesAutoresizingMaskIntoConstraints = false

        badgeContainer.wantsLayer = true
        badgeContainer.layer?.cornerRadius = 10.5
        badgeContainer.layer?.cornerCurve = .continuous
        badgeContainer.translatesAutoresizingMaskIntoConstraints = false

        badgeDot.wantsLayer = true
        badgeDot.layer?.cornerRadius = 3.5
        badgeDot.translatesAutoresizingMaskIntoConstraints = false

        badgeLabel.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        badgeLabel.lineBreakMode = .byTruncatingTail
        badgeLabel.translatesAutoresizingMaskIntoConstraints = false

        badgeContainer.addSubview(badgeDot)
        badgeContainer.addSubview(badgeLabel)
        NSLayoutConstraint.activate([
            badgeContainer.heightAnchor.constraint(equalToConstant: 22),
            badgeDot.leadingAnchor.constraint(equalTo: badgeContainer.leadingAnchor, constant: 8),
            badgeDot.centerYAnchor.constraint(equalTo: badgeContainer.centerYAnchor),
            badgeDot.widthAnchor.constraint(equalToConstant: 7),
            badgeDot.heightAnchor.constraint(equalToConstant: 7),
            badgeLabel.leadingAnchor.constraint(equalTo: badgeDot.trailingAnchor, constant: 5),
            badgeLabel.trailingAnchor.constraint(equalTo: badgeContainer.trailingAnchor, constant: -9),
            badgeLabel.centerYAnchor.constraint(equalTo: badgeContainer.centerYAnchor),
        ])

        focusMetaLabel.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        focusMetaLabel.textColor = .secondaryLabelColor
        focusMetaLabel.lineBreakMode = .byTruncatingTail

        let headerSpacer = NSView()
        headerSpacer.setContentHuggingPriority(.defaultLow, for: .horizontal)

        closeBtn.configure(
            title: "",
            symbol: "xmark",
            symbolSize: 10,
            tooltip: "结束本次休息并返回",
            style: .iconClose,
            height: 22,
            horizontalPadding: 0
        )
        closeBtn.target = self
        closeBtn.action = #selector(finishOrSkipClicked)

        headerRow.addArrangedSubview(badgeContainer)
        headerRow.addArrangedSubview(focusMetaLabel)
        headerRow.addArrangedSubview(headerSpacer)
        headerRow.addArrangedSubview(closeBtn)

        // 2. Pet dialogue message
        messageLabel.font = NSFont.systemFont(ofSize: 13.5, weight: .semibold)
        messageLabel.textColor = .labelColor
        messageLabel.alignment = .center
        messageLabel.maximumNumberOfLines = 2
        messageLabel.lineBreakMode = .byWordWrapping
        messageLabel.translatesAutoresizingMaskIntoConstraints = false

        // 3. Large tabular countdown
        countdownLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 48, weight: .bold)
        countdownLabel.textColor = .labelColor
        countdownLabel.alignment = .center
        countdownLabel.translatesAutoresizingMaskIntoConstraints = false

        // 4. Guidance subtitle
        guidanceLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .regular)
        guidanceLabel.textColor = .secondaryLabelColor
        guidanceLabel.alignment = .center
        guidanceLabel.lineBreakMode = .byTruncatingTail
        guidanceLabel.translatesAutoresizingMaskIntoConstraints = false

        // 5. Progress bar
        progressBar.translatesAutoresizingMaskIntoConstraints = false
        progressBar.heightAnchor.constraint(equalToConstant: 7).isActive = true

        // 6. Live rest duration presets
        durationRow.orientation = .horizontal
        durationRow.alignment = .centerY
        durationRow.spacing = 6
        durationRow.translatesAutoresizingMaskIntoConstraints = false

        durationPrefixLabel.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        durationPrefixLabel.textColor = .secondaryLabelColor
        durationRow.addArrangedSubview(durationPrefixLabel)

        durationPresetBtns.removeAll()
        for mins in [1, 3, 5, 10] {
            let btn = RestBreakPillButton()
            btn.configure(
                title: "\(mins)分",
                tooltip: "将本次休息倒计时调整为 \(mins) 分钟",
                style: .ghost,
                height: 23,
                horizontalPadding: 8,
                font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .medium)
            )
            btn.tag = mins
            btn.target = self
            btn.action = #selector(durationPresetClicked(_:))
            durationPresetBtns.append((mins, btn))
            durationRow.addArrangedSubview(btn)
        }

        extendOneMinBtn.configure(
            title: "+1分",
            tooltip: "为本次休息追加 1 分钟",
            style: .ghost,
            height: 23,
            horizontalPadding: 8,
            font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .medium)
        )
        extendOneMinBtn.target = self
        extendOneMinBtn.action = #selector(extendOneMinuteClicked)
        durationRow.addArrangedSubview(extendOneMinBtn)

        // 7. Bottom action row
        actionsRow.orientation = .horizontal
        actionsRow.alignment = .centerY
        actionsRow.distribution = .fill
        actionsRow.spacing = 8
        actionsRow.translatesAutoresizingMaskIntoConstraints = false

        pauseBtn.configure(
            title: "暂停",
            symbol: "pause.fill",
            symbolSize: 10.5,
            tooltip: "暂停 / 继续休息倒计时",
            style: .ghost,
            height: 31,
            horizontalPadding: 12,
            font: NSFont.systemFont(ofSize: 12, weight: .medium)
        )
        pauseBtn.target = self
        pauseBtn.action = #selector(togglePauseClicked)

        snoozeBtn.configure(
            title: "延后 5 分钟",
            symbol: "clock.arrow.circlepath",
            symbolSize: 11,
            tooltip: "先回到工作，5 分钟后再来提醒休息",
            style: .softAccent(.restPopupAmber),
            height: 31,
            horizontalPadding: 12,
            font: NSFont.systemFont(ofSize: 12, weight: .semibold)
        )
        snoozeBtn.target = self
        snoozeBtn.action = #selector(snoozeClicked)

        finishBtn.configure(
            title: "提前结束",
            symbol: "checkmark.circle",
            symbolSize: 11.5,
            tooltip: "结束本次休息并让桌宠回到原位",
            style: .ghost,
            height: 31,
            horizontalPadding: 13,
            font: NSFont.systemFont(ofSize: 12, weight: .semibold)
        )
        finishBtn.target = self
        finishBtn.action = #selector(finishOrSkipClicked)

        actionsRow.addArrangedSubview(pauseBtn)
        actionsRow.addArrangedSubview(snoozeBtn)
        actionsRow.addArrangedSubview(finishBtn)

        rootStack.addArrangedSubview(headerRow)
        rootStack.setCustomSpacing(10, after: headerRow)
        rootStack.addArrangedSubview(messageLabel)
        rootStack.setCustomSpacing(6, after: messageLabel)
        rootStack.addArrangedSubview(countdownLabel)
        rootStack.setCustomSpacing(2, after: countdownLabel)
        rootStack.addArrangedSubview(guidanceLabel)
        rootStack.setCustomSpacing(11, after: guidanceLabel)
        rootStack.addArrangedSubview(progressBar)
        rootStack.setCustomSpacing(13, after: progressBar)
        rootStack.addArrangedSubview(durationRow)
        rootStack.setCustomSpacing(13, after: durationRow)
        rootStack.addArrangedSubview(actionsRow)

        NSLayoutConstraint.activate([
            headerRow.widthAnchor.constraint(equalTo: rootStack.widthAnchor),
            messageLabel.widthAnchor.constraint(equalTo: rootStack.widthAnchor),
            guidanceLabel.widthAnchor.constraint(equalTo: rootStack.widthAnchor),
            progressBar.widthAnchor.constraint(equalTo: rootStack.widthAnchor),
        ])
    }

    private func accentColor(for tone: PetStatusTone, completed: Bool) -> NSColor {
        if completed {
            return .restPopupEmerald
        }
        switch tone {
        case .restTsundere: return .restPopupRose
        case .rest: return .restPopupTeal
        default: return .restPopupRose
        }
    }

    func show(presentation: Presentation, atCardFrame cardFrame: CGRect, animated: Bool = true) {
        visibilityToken += 1
        currentStyle = presentation.style
        currentActionChoice = presentation.actionChoice
        currentAccent = accentColor(for: presentation.tone, completed: false)

        cardSurface.accentColor = currentAccent
        badgeDot.layer?.backgroundColor = currentAccent.cgColor
        badgeContainer.layer?.backgroundColor = currentAccent.withAlphaComponent(0.15).cgColor
        badgeLabel.textColor = currentAccent
        badgeLabel.stringValue = presentation.isPreview
            ? "居中督促试看 · \(presentation.actionLabel)"
            : "居中休息 · \(presentation.actionLabel)"
        focusMetaLabel.stringValue = "已连续专注 \(presentation.workIntervalMinutes) 分钟"
        messageLabel.stringValue = presentation.message

        lastRenderedSecond = -1
        lastRenderedCompleted = false
        lastRenderedPaused = false
        lastRenderedTotalMinutes = -1

        updateCountdown(
            remainingSeconds: presentation.remainingSeconds,
            totalSeconds: presentation.totalSeconds,
            progress: 0,
            isPaused: false,
            isCompleted: false,
            autoReturnRemainingSeconds: 0,
            force: true
        )

        let panelFrame = cardFrame.insetBy(dx: -shadowPad, dy: -shadowPad)
        panel.setFrame(panelFrame, display: true, animate: false)
        hostView.layoutSubtreeIfNeeded()

        if !animated {
            panel.alphaValue = 1.0
            cardSurface.layer?.transform = CATransform3DIdentity
            panel.orderFrontRegardless()
            return
        }

        let wasVisible = panel.isVisible && panel.alphaValue > 0.8
        if !wasVisible {
            panel.alphaValue = 0.0
            panel.orderFrontRegardless()
            if let layer = cardSurface.layer {
                layer.removeAllAnimations()
                let bounds = layer.bounds
                if bounds.width > 0 && bounds.height > 0 {
                    let cx = bounds.midX
                    let cy = bounds.midY
                    var fromTransform = CATransform3DIdentity
                    fromTransform = CATransform3DTranslate(fromTransform, cx, cy - 10, 0)
                    fromTransform = CATransform3DScale(fromTransform, 0.86, 0.86, 1.0)
                    fromTransform = CATransform3DTranslate(fromTransform, -cx, -cy, 0)
                    let spring = CABasicAnimation(keyPath: "transform")
                    spring.fromValue = NSValue(caTransform3D: fromTransform)
                    spring.toValue = NSValue(caTransform3D: CATransform3DIdentity)
                    spring.duration = 0.28
                    spring.timingFunction = CAMediaTimingFunction(controlPoints: 0.20, 1.18, 0.34, 1.0)
                    layer.transform = CATransform3DIdentity
                    layer.add(spring, forKey: "centerBreakPopupEnter")
                }
            }
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.24
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                panel.animator().alphaValue = 1.0
            }
        } else {
            panel.orderFrontRegardless()
        }
    }

    func updateCountdown(
        remainingSeconds: TimeInterval,
        totalSeconds: TimeInterval,
        progress: Double,
        isPaused: Bool,
        isCompleted: Bool,
        autoReturnRemainingSeconds: TimeInterval,
        force: Bool = false
    ) {
        let displaySec = max(0, Int(ceil(remainingSeconds)))
        let totalMins = max(1, Int((totalSeconds / 60.0).rounded()))
        let activeTint = isCompleted ? NSColor.restPopupEmerald : currentAccent

        progressBar.accentColor = activeTint
        progressBar.isPausedVisual = isPaused
        progressBar.progress = CGFloat(isCompleted ? 1.0 : progress)

        let stateChanged = force
            || displaySec != lastRenderedSecond
            || isCompleted != lastRenderedCompleted
            || isPaused != lastRenderedPaused
            || totalMins != lastRenderedTotalMinutes

        guard stateChanged else { return }

        lastRenderedSecond = displaySec
        lastRenderedCompleted = isCompleted
        lastRenderedPaused = isPaused
        lastRenderedTotalMinutes = totalMins

        cardSurface.accentColor = activeTint
        badgeDot.layer?.backgroundColor = activeTint.cgColor
        badgeContainer.layer?.backgroundColor = activeTint.withAlphaComponent(0.15).cgColor
        badgeLabel.textColor = activeTint

        if isCompleted {
            countdownLabel.stringValue = "00:00"
            countdownLabel.textColor = .restPopupEmerald
            let autoSec = max(1, Int(ceil(autoReturnRemainingSeconds)))
            guidanceLabel.stringValue = PetRestReminderScheduler.restGuidanceText(
                style: currentStyle,
                actionChoice: currentActionChoice,
                isPaused: false,
                isCompleted: true
            )
            pauseBtn.isHidden = true
            snoozeBtn.isHidden = true
            durationRow.isHidden = false
            finishBtn.configure(
                title: "继续专注（\(autoSec)s）",
                symbol: "sparkles",
                symbolSize: 11.5,
                tooltip: "立即结束休息并让桌宠回到原位",
                style: .solidAccent(.restPopupEmerald),
                height: 31,
                horizontalPadding: 16,
                font: NSFont.systemFont(ofSize: 12.5, weight: .semibold)
            )
        } else {
            countdownLabel.stringValue = PetRestReminderScheduler.formatCountdown(seconds: TimeInterval(displaySec))
            countdownLabel.textColor = isPaused ? .secondaryLabelColor : .labelColor
            guidanceLabel.stringValue = PetRestReminderScheduler.restGuidanceText(
                style: currentStyle,
                actionChoice: currentActionChoice,
                isPaused: isPaused,
                isCompleted: false
            )
            pauseBtn.isHidden = false
            snoozeBtn.isHidden = false
            pauseBtn.configure(
                title: isPaused ? "继续" : "暂停",
                symbol: isPaused ? "play.fill" : "pause.fill",
                symbolSize: 10.5,
                tooltip: isPaused ? "继续本次休息倒计时" : "暂停本次休息倒计时",
                style: isPaused ? .softAccent(activeTint) : .ghost,
                height: 31,
                horizontalPadding: 12,
                font: NSFont.systemFont(ofSize: 12, weight: isPaused ? .semibold : .medium)
            )
            finishBtn.configure(
                title: "提前结束",
                symbol: "checkmark.circle",
                symbolSize: 11.5,
                tooltip: "结束本次休息并让桌宠回到原位",
                style: .ghost,
                height: 31,
                horizontalPadding: 13,
                font: NSFont.systemFont(ofSize: 12, weight: .semibold)
            )
        }

        // Sync preset chips
        let exactTotalSecs = Int(totalSeconds.rounded())
        for (mins, btn) in durationPresetBtns {
            let active = !isCompleted && (exactTotalSecs == mins * 60)
            btn.configure(
                title: "\(mins)分",
                tooltip: "将本次休息倒计时调整为 \(mins) 分钟",
                style: active ? .softAccent(activeTint) : .ghost,
                height: 23,
                horizontalPadding: 8,
                font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: active ? .semibold : .medium)
            )
        }
    }

    func dismiss(animated: Bool = true) {
        visibilityToken += 1
        let token = visibilityToken
        guard panel.isVisible else {
            panel.alphaValue = 0
            return
        }
        if !animated {
            panel.alphaValue = 0
            panel.orderOut(nil)
            return
        }
        if let layer = cardSurface.layer {
            let bounds = layer.bounds
            let cx = bounds.midX
            let cy = bounds.midY
            var toTransform = CATransform3DIdentity
            toTransform = CATransform3DTranslate(toTransform, cx, cy - 6, 0)
            toTransform = CATransform3DScale(toTransform, 0.92, 0.92, 1.0)
            toTransform = CATransform3DTranslate(toTransform, -cx, -cy, 0)
            let anim = CABasicAnimation(keyPath: "transform")
            anim.fromValue = NSValue(caTransform3D: layer.presentation()?.transform ?? CATransform3DIdentity)
            anim.toValue = NSValue(caTransform3D: toTransform)
            anim.duration = 0.19
            anim.timingFunction = CAMediaTimingFunction(name: .easeIn)
            layer.add(anim, forKey: "centerBreakPopupExit")
        }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.19
            ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
            panel.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            DispatchQueue.main.async {
                guard let self, self.visibilityToken == token else { return }
                self.panel.orderOut(nil)
                self.cardSurface.layer?.removeAllAnimations()
                self.cardSurface.layer?.transform = CATransform3DIdentity
            }
        })
    }

    // MARK: - Actions

    @objc private func durationPresetClicked(_ sender: NSButton) {
        guard sender.tag > 0 else { return }
        callbacks.onSelectDurationMinutes(sender.tag)
    }

    @objc private func extendOneMinuteClicked() {
        callbacks.onExtendOneMinute()
    }

    @objc private func togglePauseClicked() {
        callbacks.onTogglePause()
    }

    @objc private func snoozeClicked() {
        callbacks.onSnooze(5)
    }

    @objc private func finishOrSkipClicked() {
        callbacks.onFinishOrSkip()
    }
}
