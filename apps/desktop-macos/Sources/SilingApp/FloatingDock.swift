import AppKit
import CoreGraphics
import SilingCore

private extension NSColor {
    /// Exact Siling Logo Crimson (#E02424) for native floating dock accents & borders.
    static let silingCrimson = NSColor(srgbRed: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 1.0)
    static let silingRestTeal = NSColor(srgbRed: 0.12, green: 0.72, blue: 0.56, alpha: 1.0)
    static let silingTsundereRose = NSColor(srgbRed: 0.94, green: 0.34, blue: 0.44, alpha: 1.0)
}

private final class DockPanel: NSPanel {
    var allowsKeyFocus: Bool = false
    var onLeftMouseDown: ((NSEvent) -> Bool)?

    override var canBecomeKey: Bool { allowsKeyFocus }
    override var canBecomeMain: Bool { false }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if allowsKeyFocus && handleStandardEditKeyEquivalent(event) {
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown,
           let handler = onLeftMouseDown,
           handler(event) {
            return
        }
        super.sendEvent(event)
    }
}

private final class PassthroughContainerView: NSView {
    override var isOpaque: Bool { false }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        return hit === self ? nil : hit
    }
}

private final class DropContainerView: NSView {
    var onDragEntered: ((NSDraggingInfo) -> NSDragOperation)?
    var onDragUpdated: ((NSDraggingInfo) -> NSDragOperation)?
    var onDragExited: (() -> Void)?
    var onPerformDrop: ((NSDraggingInfo) -> Bool)?
    var interactiveRegions: () -> [NSView] = { [] }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        registerForDraggedTypes(DockDropParser.acceptedPasteboardTypes)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    override var isOpaque: Bool { false }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let inSelf = convert(point, from: superview)
        for region in interactiveRegions() {
            guard !region.isHidden, region.alphaValue > 0.01, let regionSuper = region.superview else { continue }
            let inRegionSuper = regionSuper.convert(inSelf, from: self)
            if let hit = region.hitTest(inRegionSuper) {
                return hit
            }
        }
        return nil
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        onDragEntered?(sender) ?? []
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        onDragUpdated?(sender) ?? .copy
    }

    override func draggingExited(_ sender: NSDraggingInfo?) {
        onDragExited?()
    }

    override func draggingEnded(_ sender: NSDraggingInfo) {
        onDragExited?()
    }

    override func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool {
        true
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        onPerformDrop?(sender) ?? false
    }
}

/// Refined Apple-native frosted glass surface with optional character speech-bubble tail,
/// continuous-corner mask, inner specular rim, adaptive border, and soft CALayer shadow.
private final class GlassSurfaceView: NSView {
    let effectView = NSVisualEffectView()
    let contentContainer = NSView()
    private let maskLayer = CAShapeLayer()
    private let borderLayer = CAShapeLayer()
    private let highlightLayer = CAShapeLayer()

    private var contentLeadingConstraint: NSLayoutConstraint!
    private var contentTrailingConstraint: NSLayoutConstraint!
    private var contentTopConstraint: NSLayoutConstraint!
    private var contentBottomConstraint: NSLayoutConstraint!

    let tailHeight: CGFloat = 8.0
    let tailWidth: CGFloat = 14.0

    var cornerRadius: CGFloat = 16 {
        didSet {
            if abs(oldValue - cornerRadius) > 0.5 {
                updateSurfaceGeometry()
            }
        }
    }
    private(set) var tailEdge: PetBubblePlacement? = nil
    private(set) var tailOffset: CGFloat = 0

    var isDragging: Bool = false { didSet { if oldValue != isDragging { updateBorderColors() } } }
    var isAlerting: Bool = false { didSet { if oldValue != isAlerting { updateBorderColors() } } }
    var isDropTargeted: Bool = false { didSet { if oldValue != isDropTargeted { updateBorderColors() } } }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.masksToBounds = false
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.24
        layer?.shadowRadius = 11
        layer?.shadowOffset = CGSize(width: 0, height: -4)

        effectView.material = .popover
        effectView.blendingMode = .behindWindow
        effectView.state = .active
        effectView.wantsLayer = true
        effectView.layer?.masksToBounds = true
        effectView.translatesAutoresizingMaskIntoConstraints = false
        addSubview(effectView)

        contentContainer.wantsLayer = true
        contentContainer.layer?.backgroundColor = NSColor.clear.cgColor
        contentContainer.translatesAutoresizingMaskIntoConstraints = false
        effectView.addSubview(contentContainer)

        contentLeadingConstraint = contentContainer.leadingAnchor.constraint(equalTo: effectView.leadingAnchor)
        contentTrailingConstraint = contentContainer.trailingAnchor.constraint(equalTo: effectView.trailingAnchor)
        contentTopConstraint = contentContainer.topAnchor.constraint(equalTo: effectView.topAnchor)
        contentBottomConstraint = contentContainer.bottomAnchor.constraint(equalTo: effectView.bottomAnchor)

        NSLayoutConstraint.activate([
            effectView.leadingAnchor.constraint(equalTo: leadingAnchor),
            effectView.trailingAnchor.constraint(equalTo: trailingAnchor),
            effectView.topAnchor.constraint(equalTo: topAnchor),
            effectView.bottomAnchor.constraint(equalTo: bottomAnchor),
            contentLeadingConstraint,
            contentTrailingConstraint,
            contentTopConstraint,
            contentBottomConstraint,
        ])

        borderLayer.fillColor = nil
        borderLayer.lineWidth = 1.0
        borderLayer.lineJoin = .round
        highlightLayer.fillColor = nil
        highlightLayer.lineWidth = 0.75
        highlightLayer.lineJoin = .round

        effectView.layer?.addSublayer(highlightLayer)
        effectView.layer?.addSublayer(borderLayer)
        updateSurfaceGeometry()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    func setSpeechTail(edge: PetBubblePlacement?, offset: CGFloat) {
        let edgeChanged = (tailEdge != edge)
        let offsetChanged = abs(tailOffset - offset) > 0.5
        guard edgeChanged || offsetChanged else { return }
        tailEdge = edge
        tailOffset = offset
        if edgeChanged {
            contentLeadingConstraint.constant = (edge == .left) ? tailHeight : 0
            contentTrailingConstraint.constant = (edge == .right) ? -tailHeight : 0
            contentTopConstraint.constant = (edge == .top) ? tailHeight : 0
            contentBottomConstraint.constant = (edge == .bottom) ? -tailHeight : 0
            needsLayout = true
        }
        updateSurfaceGeometry()
    }

    override func layout() {
        super.layout()
        updateSurfaceGeometry()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateBorderColors()
    }

    /// Builds a continuous closed CGPath for either a plain capsule (`tailEdge == nil`)
    /// or a character dialogue speech bubble with a smooth curved directional tail.
    private func makeBubblePath(in rect: CGRect, inset: CGFloat) -> CGPath {
        guard let edge = tailEdge else {
            let rRect = rect.insetBy(dx: inset, dy: inset)
            let rad = max(0, min(cornerRadius - inset, min(rRect.width, rRect.height) * 0.5))
            return CGPath(roundedRect: rRect, cornerWidth: rad, cornerHeight: rad, transform: nil)
        }

        let th = tailHeight
        let bodyRaw: CGRect
        switch edge {
        case .bottom:
            bodyRaw = CGRect(x: rect.minX, y: rect.minY + th, width: rect.width, height: max(2, rect.height - th))
        case .top:
            bodyRaw = CGRect(x: rect.minX, y: rect.minY, width: rect.width, height: max(2, rect.height - th))
        case .right:
            bodyRaw = CGRect(x: rect.minX, y: rect.minY, width: max(2, rect.width - th), height: rect.height)
        case .left:
            bodyRaw = CGRect(x: rect.minX + th, y: rect.minY, width: max(2, rect.width - th), height: rect.height)
        }

        let b = bodyRaw.insetBy(dx: inset, dy: inset)
        guard b.width > 4 && b.height > 4 else {
            return CGPath(rect: rect, transform: nil)
        }

        let r = max(2, min(cornerRadius - inset, min(b.width, b.height) * 0.48))
        let halfW = min(tailWidth * 0.5, max(3.5, (edge == .top || edge == .bottom ? b.width : b.height) * 0.25))
        let tipRound: CGFloat = 1.35

        let path = CGMutablePath()

        switch edge {
        case .bottom:
            let minTx = b.minX + r + halfW
            let maxTx = b.maxX - r - halfW
            let tx = min(max(minTx, rect.minX + tailOffset), max(minTx, maxTx))
            let tipY = rect.minY + inset
            path.move(to: CGPoint(x: b.minX + r, y: b.minY))
            if maxTx >= minTx {
                path.addLine(to: CGPoint(x: tx - halfW, y: b.minY))
                path.addQuadCurve(to: CGPoint(x: tx - tipRound, y: tipY + tipRound), control: CGPoint(x: tx - halfW * 0.45, y: b.minY))
                path.addQuadCurve(to: CGPoint(x: tx + tipRound, y: tipY + tipRound), control: CGPoint(x: tx, y: tipY))
                path.addQuadCurve(to: CGPoint(x: tx + halfW, y: b.minY), control: CGPoint(x: tx + halfW * 0.45, y: b.minY))
            }
            path.addLine(to: CGPoint(x: b.maxX - r, y: b.minY))
            path.addArc(tangent1End: CGPoint(x: b.maxX, y: b.minY), tangent2End: CGPoint(x: b.maxX, y: b.minY + r), radius: r)
            path.addLine(to: CGPoint(x: b.maxX, y: b.maxY - r))
            path.addArc(tangent1End: CGPoint(x: b.maxX, y: b.maxY), tangent2End: CGPoint(x: b.maxX - r, y: b.maxY), radius: r)
            path.addLine(to: CGPoint(x: b.minX + r, y: b.maxY))
            path.addArc(tangent1End: CGPoint(x: b.minX, y: b.maxY), tangent2End: CGPoint(x: b.minX, y: b.maxY - r), radius: r)
            path.addLine(to: CGPoint(x: b.minX, y: b.minY + r))
            path.addArc(tangent1End: CGPoint(x: b.minX, y: b.minY), tangent2End: CGPoint(x: b.minX + r, y: b.minY), radius: r)

        case .top:
            let minTx = b.minX + r + halfW
            let maxTx = b.maxX - r - halfW
            let tx = min(max(minTx, rect.minX + tailOffset), max(minTx, maxTx))
            let tipY = rect.maxY - inset
            path.move(to: CGPoint(x: b.minX + r, y: b.minY))
            path.addLine(to: CGPoint(x: b.maxX - r, y: b.minY))
            path.addArc(tangent1End: CGPoint(x: b.maxX, y: b.minY), tangent2End: CGPoint(x: b.maxX, y: b.minY + r), radius: r)
            path.addLine(to: CGPoint(x: b.maxX, y: b.maxY - r))
            path.addArc(tangent1End: CGPoint(x: b.maxX, y: b.maxY), tangent2End: CGPoint(x: b.maxX - r, y: b.maxY), radius: r)
            if maxTx >= minTx {
                path.addLine(to: CGPoint(x: tx + halfW, y: b.maxY))
                path.addQuadCurve(to: CGPoint(x: tx + tipRound, y: tipY - tipRound), control: CGPoint(x: tx + halfW * 0.45, y: b.maxY))
                path.addQuadCurve(to: CGPoint(x: tx - tipRound, y: tipY - tipRound), control: CGPoint(x: tx, y: tipY))
                path.addQuadCurve(to: CGPoint(x: tx - halfW, y: b.maxY), control: CGPoint(x: tx - halfW * 0.45, y: b.maxY))
            }
            path.addLine(to: CGPoint(x: b.minX + r, y: b.maxY))
            path.addArc(tangent1End: CGPoint(x: b.minX, y: b.maxY), tangent2End: CGPoint(x: b.minX, y: b.maxY - r), radius: r)
            path.addLine(to: CGPoint(x: b.minX, y: b.minY + r))
            path.addArc(tangent1End: CGPoint(x: b.minX, y: b.minY), tangent2End: CGPoint(x: b.minX + r, y: b.minY), radius: r)

        case .right:
            let minTy = b.minY + r + halfW
            let maxTy = b.maxY - r - halfW
            let ty = min(max(minTy, rect.minY + tailOffset), max(minTy, maxTy))
            let tipX = rect.maxX - inset
            path.move(to: CGPoint(x: b.minX + r, y: b.minY))
            path.addLine(to: CGPoint(x: b.maxX - r, y: b.minY))
            path.addArc(tangent1End: CGPoint(x: b.maxX, y: b.minY), tangent2End: CGPoint(x: b.maxX, y: b.minY + r), radius: r)
            if maxTy >= minTy {
                path.addLine(to: CGPoint(x: b.maxX, y: ty - halfW))
                path.addQuadCurve(to: CGPoint(x: tipX - tipRound, y: ty - tipRound), control: CGPoint(x: b.maxX, y: ty - halfW * 0.45))
                path.addQuadCurve(to: CGPoint(x: tipX - tipRound, y: ty + tipRound), control: CGPoint(x: tipX, y: ty))
                path.addQuadCurve(to: CGPoint(x: b.maxX, y: ty + halfW), control: CGPoint(x: b.maxX, y: ty + halfW * 0.45))
            }
            path.addLine(to: CGPoint(x: b.maxX, y: b.maxY - r))
            path.addArc(tangent1End: CGPoint(x: b.maxX, y: b.maxY), tangent2End: CGPoint(x: b.maxX - r, y: b.maxY), radius: r)
            path.addLine(to: CGPoint(x: b.minX + r, y: b.maxY))
            path.addArc(tangent1End: CGPoint(x: b.minX, y: b.maxY), tangent2End: CGPoint(x: b.minX, y: b.maxY - r), radius: r)
            path.addLine(to: CGPoint(x: b.minX, y: b.minY + r))
            path.addArc(tangent1End: CGPoint(x: b.minX, y: b.minY), tangent2End: CGPoint(x: b.minX + r, y: b.minY), radius: r)

        case .left:
            let minTy = b.minY + r + halfW
            let maxTy = b.maxY - r - halfW
            let ty = min(max(minTy, rect.minY + tailOffset), max(minTy, maxTy))
            let tipX = rect.minX + inset
            path.move(to: CGPoint(x: b.minX + r, y: b.minY))
            path.addLine(to: CGPoint(x: b.maxX - r, y: b.minY))
            path.addArc(tangent1End: CGPoint(x: b.maxX, y: b.minY), tangent2End: CGPoint(x: b.maxX, y: b.minY + r), radius: r)
            path.addLine(to: CGPoint(x: b.maxX, y: b.maxY - r))
            path.addArc(tangent1End: CGPoint(x: b.maxX, y: b.maxY), tangent2End: CGPoint(x: b.maxX - r, y: b.maxY), radius: r)
            path.addLine(to: CGPoint(x: b.minX + r, y: b.maxY))
            path.addArc(tangent1End: CGPoint(x: b.minX, y: b.maxY), tangent2End: CGPoint(x: b.minX, y: b.maxY - r), radius: r)
            if maxTy >= minTy {
                path.addLine(to: CGPoint(x: b.minX, y: ty + halfW))
                path.addQuadCurve(to: CGPoint(x: tipX + tipRound, y: ty + tipRound), control: CGPoint(x: b.minX, y: ty + halfW * 0.45))
                path.addQuadCurve(to: CGPoint(x: tipX + tipRound, y: ty - tipRound), control: CGPoint(x: tipX, y: ty))
                path.addQuadCurve(to: CGPoint(x: b.minX, y: ty - halfW), control: CGPoint(x: b.minX, y: ty - halfW * 0.45))
            }
            path.addLine(to: CGPoint(x: b.minX, y: b.minY + r))
            path.addArc(tangent1End: CGPoint(x: b.minX, y: b.minY), tangent2End: CGPoint(x: b.minX + r, y: b.minY), radius: r)
        }

        path.closeSubpath()
        return path
    }

    private func updateSurfaceGeometry() {
        guard bounds.width > 4 && bounds.height > 4 else { return }
        let outerPath = makeBubblePath(in: bounds, inset: 0)
        if tailEdge == nil {
            let r = min(cornerRadius, min(bounds.width, bounds.height) * 0.5)
            effectView.layer?.mask = nil
            effectView.layer?.cornerRadius = r
            effectView.layer?.cornerCurve = .continuous
        } else {
            effectView.layer?.cornerRadius = 0
            maskLayer.frame = bounds
            maskLayer.path = outerPath
            effectView.layer?.mask = maskLayer
        }

        layer?.shadowPath = outerPath

        borderLayer.frame = bounds
        borderLayer.path = makeBubblePath(in: bounds, inset: 0.75)

        highlightLayer.frame = bounds
        highlightLayer.path = makeBubblePath(in: bounds, inset: 1.5)

        updateBorderColors()
    }

    private func updateBorderColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            layer?.shadowOpacity = isDark ? 0.36 : 0.16

            if isDropTargeted {
                borderLayer.lineWidth = 1.8
                borderLayer.lineDashPattern = [5, 3]
                borderLayer.strokeColor = NSColor.systemTeal.withAlphaComponent(0.95).cgColor
            } else if isDragging {
                borderLayer.lineWidth = 1.5
                borderLayer.lineDashPattern = nil
                borderLayer.strokeColor = NSColor.silingCrimson.withAlphaComponent(0.88).cgColor
            } else if isAlerting {
                borderLayer.lineWidth = 1.35
                borderLayer.lineDashPattern = nil
                borderLayer.strokeColor = NSColor.silingCrimson.withAlphaComponent(0.78).cgColor
            } else {
                borderLayer.lineWidth = 0.9
                borderLayer.lineDashPattern = nil
                borderLayer.strokeColor = (isDark
                    ? NSColor.white.withAlphaComponent(0.18)
                    : NSColor.black.withAlphaComponent(0.12)
                ).cgColor
            }

            highlightLayer.strokeColor = (isDark
                ? NSColor.white.withAlphaComponent(0.08)
                : NSColor.white.withAlphaComponent(0.45)
            ).cgColor
        }
    }
}

/// Modern macOS capsule button with true edge padding, crisp SF Symbols,
/// hover elevation, and soft tinted accents (no manual whitespace padding hacks).
private final class DockPillButton: NSButton {
    enum VisualStyle {
        case ghost
        case softAccent(NSColor)
        case pillBadge(NSColor)
        case flatText
    }

    var visualStyle: VisualStyle = .ghost {
        didSet { refreshVisualState() }
    }
    var horizontalPadding: CGFloat = 8 {
        didSet { invalidateIntrinsicContentSize() }
    }
    var fixedHeight: CGFloat = 26 {
        didSet { invalidateIntrinsicContentSize() }
    }
    var isExternallyPressed: Bool = false {
        didSet {
            if oldValue != isExternallyPressed {
                refreshVisualState()
            }
        }
    }

    private var isNativeHighlighted: Bool = false
    private var isHovered: Bool = false
    private var trackingArea: NSTrackingArea?

    override func highlight(_ flag: Bool) {
        super.highlight(flag)
        if isNativeHighlighted != flag {
            isNativeHighlighted = flag
            refreshVisualState()
        }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        bezelStyle = .rounded
        isBordered = false
        wantsLayer = true
        layer?.cornerRadius = 9
        layer?.cornerCurve = .continuous
        font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    override var intrinsicContentSize: NSSize {
        var size = super.intrinsicContentSize
        if title.isEmpty {
            size.width = max(fixedHeight, size.width + horizontalPadding * 1.2)
        } else {
            size.width += horizontalPadding * 2
        }
        size.height = fixedHeight
        return size
    }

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
        super.mouseEntered(with: event)
        isHovered = true
        refreshVisualState()
    }

    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        isHovered = false
        refreshVisualState()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshVisualState()
    }

    func configure(
        title: String,
        symbol: String? = nil,
        symbolSize: CGFloat = 11.5,
        tooltip: String? = nil,
        style: VisualStyle = .ghost,
        height: CGFloat = 26,
        horizontalPadding: CGFloat = 8
    ) {
        self.title = title
        if let tooltip { self.toolTip = tooltip }
        self.fixedHeight = height
        self.horizontalPadding = horizontalPadding
        self.visualStyle = style
        self.layer?.cornerRadius = min(11, height * 0.42)

        if let symbol {
            let cfg = NSImage.SymbolConfiguration(pointSize: symbolSize, weight: .semibold)
            if let base = NSImage(systemSymbolName: symbol, accessibilityDescription: title.isEmpty ? symbol : title) {
                let img = base.withSymbolConfiguration(cfg) ?? base
                img.isTemplate = true
                self.image = img
                self.imagePosition = title.isEmpty ? .imageOnly : .imageLeading
                self.imageHugsTitle = true
            }
        } else {
            self.image = nil
            self.imagePosition = .noImage
        }

        invalidateIntrinsicContentSize()
        refreshVisualState()
    }

    func refreshVisualState() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let pressed = isExternallyPressed || isNativeHighlighted

            switch visualStyle {
            case .ghost:
                contentTintColor = .labelColor
                if pressed {
                    layer?.backgroundColor = (isDark ? NSColor.white.withAlphaComponent(0.18) : NSColor.black.withAlphaComponent(0.12)).cgColor
                } else if isHovered {
                    layer?.backgroundColor = (isDark ? NSColor.white.withAlphaComponent(0.11) : NSColor.black.withAlphaComponent(0.065)).cgColor
                } else {
                    layer?.backgroundColor = NSColor.clear.cgColor
                }

            case .softAccent(let color):
                contentTintColor = color
                if pressed {
                    layer?.backgroundColor = color.withAlphaComponent(isDark ? 0.34 : 0.24).cgColor
                } else if isHovered {
                    layer?.backgroundColor = color.withAlphaComponent(isDark ? 0.24 : 0.16).cgColor
                } else {
                    layer?.backgroundColor = color.withAlphaComponent(isDark ? 0.15 : 0.10).cgColor
                }

            case .pillBadge(let color):
                contentTintColor = .white
                layer?.cornerRadius = fixedHeight * 0.5
                if pressed {
                    layer?.backgroundColor = color.blended(withFraction: 0.2, of: .black)?.cgColor ?? color.cgColor
                } else if isHovered {
                    layer?.backgroundColor = color.withAlphaComponent(0.95).cgColor
                } else {
                    layer?.backgroundColor = color.withAlphaComponent(0.88).cgColor
                }

            case .flatText:
                contentTintColor = .secondaryLabelColor
                if pressed {
                    layer?.backgroundColor = (isDark ? NSColor.white.withAlphaComponent(0.12) : NSColor.black.withAlphaComponent(0.07)).cgColor
                } else if isHovered {
                    layer?.backgroundColor = (isDark ? NSColor.white.withAlphaComponent(0.07) : NSColor.black.withAlphaComponent(0.04)).cgColor
                } else {
                    layer?.backgroundColor = NSColor.clear.cgColor
                }
            }
        }
        alphaValue = (isExternallyPressed || isNativeHighlighted) ? 0.88 : 1.0
    }
}

private final class LevelBarView: NSView {
    private var level: CGFloat = 0
    private let labelText: String

    init(label: String) {
        self.labelText = label
        super.init(frame: NSRect(x: 0, y: 0, width: 32, height: 18))
        wantsLayer = true
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    func update(level raw: Double) {
        let clamped = CGFloat(min(1.0, max(0.0, raw * 4.5)))
        if abs(clamped - level) > 0.02 || (clamped == 0 && level != 0) {
            level = clamped
            needsDisplay = true
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 9.0, weight: .semibold),
            .foregroundColor: NSColor.secondaryLabelColor,
        ]
        (labelText as NSString).draw(at: NSPoint(x: 0, y: 3.5), withAttributes: attrs)

        let trackRect = NSRect(x: 12, y: 6.5, width: 19, height: 4.5)
        let trackPath = NSBezierPath(roundedRect: trackRect, xRadius: 2.25, yRadius: 2.25)
        NSColor.separatorColor.withAlphaComponent(0.32).setFill()
        trackPath.fill()

        if level > 0.01 {
            let fillW = max(3, trackRect.width * level)
            let fillRect = NSRect(x: trackRect.minX, y: trackRect.minY, width: fillW, height: trackRect.height)
            let fillPath = NSBezierPath(roundedRect: fillRect, xRadius: 2.25, yRadius: 2.25)
            (level > 0.85 ? NSColor.systemOrange : NSColor.systemGreen).setFill()
            fillPath.fill()
        }
    }
}

/// Codex-inspired macOS Desktop Pet Companion + Redesigned Frosted Glass Floating Dock.
///
/// Combines a frameless, cursor-tracking Codex V2 sprite companion (default: 乐正绫) with
/// Meeting Voice Recording, Quick Clip (selection / clipboard / drag-and-drop), Quick Chat,
/// live AgentHub status bubbles, and inline new-mail triage — all without stealing window focus.
final class FloatingDockController: NSObject, NSTextFieldDelegate, NSWindowDelegate, NSMenuDelegate {
    struct MailNotice {
        let unreadCount: Int
        let newCount: Int
        let accountName: String
        let sender: String
        let subject: String
        let snippet: String
        let threadId: String
        let messageId: String
        let isManualPreview: Bool
        let isDemo: Bool

        init(
            unreadCount: Int,
            newCount: Int = 1,
            accountName: String = "",
            sender: String = "",
            subject: String = "",
            snippet: String = "",
            threadId: String = "",
            messageId: String = "",
            isManualPreview: Bool = false,
            isDemo: Bool = false
        ) {
            self.unreadCount = unreadCount
            self.newCount = newCount
            self.accountName = accountName
            self.sender = sender
            self.subject = subject
            self.snippet = snippet
            self.threadId = threadId
            self.messageId = messageId
            self.isManualPreview = isManualPreview
            self.isDemo = isDemo
        }
    }

    struct PetPreference {
        var enabled: Bool
        var petId: String
        var size: PetSizePreset
        var followCursor: Bool
        var roamEnabled: Bool
        var edgeSnapEnabled: Bool
        var idleActionsEnabled: Bool
        var restReminderEnabled: Bool
        var restReminderIntervalMinutes: Int
        var restReminderStyle: PetRestReminderStyle
        var restReminderMode: PetRestReminderMode
        var restBreakDurationMinutes: Int
        var restAggressiveAction: String
    }

    struct Callbacks {
        let onStartRecording: (RecordingMode) -> Void
        let onPauseToggle: () -> Void
        let onStopRecording: () -> Void
        let onSubmitMarker: (String) -> Void
        let onClipSelection: () -> Void
        let onClipClipboard: () -> Void
        let onDropContent: (DockDropContent) -> Void
        let onOpenMeetingTab: () -> Void
        let onOpenQuickChat: () -> Void
        let onOpenQuickNote: () -> Void
        let onOpenLauncher: () -> Void
        let onOpenClipboardHistory: () -> Void
        let onCaptureScreenshot: () -> Void
        let onPinClipboardImage: () -> Void
        let onOpenMail: (String) -> Void
        let onRequestMailPreview: () -> Void
        let onMarkMailRead: (MailNotice) -> Void
        let onOpenAgentSession: (String) -> Void
        let onPetPreferenceChanged: (PetPreference) -> Void
        let onOpenCustomPetsFolder: () -> Void
        let onHideDock: () -> Void
    }

    private static let originDefaultsKey = "Siling.dockOrigin"
    private static let anchorDefaultsKey = "Siling.petAnchor"
    private static let collapsedDefaultsKey = "Siling.dockCollapsed"
    private static let dockedEdgeDefaultsKey = "Siling.petDockedEdge"

    private let panel: DockPanel
    private let containerView: DropContainerView
    private let outerStack = NSStackView()

    // Decoupled character dialogue speech-bubble window (Pet Mode) so expanding/hovering controls
    // NEVER resizes the character panel or pushes the pet away from screen edges.
    private let bubblePanel: DockPanel
    private let bubbleContainerView: DropContainerView
    private let bubbleShadowPad: CGFloat = 12.0
    private var isDockHostedInBubblePanel: Bool? = nil
    private var bubbleVisibilityToken: Int = 0
    private var isBubbleDesiredVisible: Bool = false

    // Status row displayed inside the character's dialogue bubble
    private let statusBubbleRow = NSStackView()
    private let statusBubbleDot = NSView()
    private let statusBubbleBtn = DockPillButton()
    private let statusBubbleDivider = NSView()

    private let petStageContainer = PassthroughContainerView()
    private let petSpriteView = PetSpriteView()
    private let petFloatingMailBadge = DockPillButton()
    private var petWidthConstraint: NSLayoutConstraint?
    private var petHeightConstraint: NSLayoutConstraint?

    // Sleek frosted glass dock / dialogue speech-bubble surface
    private let dockGlassSurface = GlassSurfaceView()
    private let dockRootStack = NSStackView()

    private let callbacks: Callbacks
    private var petPref: PetPreference
    private var petCatalog: [PetPackage]
    private var petStateController = PetStateController()
    private var animationTimer: Timer?
    private var lastTickUptime: TimeInterval = ProcessInfo.processInfo.systemUptime
    private var lastMouseScreenPoint: NSPoint = NSEvent.mouseLocation
    private var lastMouseMoveUptime: TimeInterval = 0
    private var lastDragSamplePoint: NSPoint = .zero
    private var lastDragSampleTime: TimeInterval = 0
    private var smoothedDragVx: CGFloat = 0

    // Hover micro-dock state (when collapsed in Pet mode)
    private var isPointerHoveringCompanion = false
    private var hoverExitWork: DispatchWorkItem?

    // Optional autonomous roam state
    private var roamNextChangeUptime: TimeInterval = 0
    private var roamTargetCenterX: CGFloat? = nil

    // Desktop edge docking & spontaneous idle performances
    private var dockedEdge: PetDockedEdge = .none
    private var lastDragEdgeCandidate: PetDockedEdge = .none
    private var nextIdleActionUptime: TimeInterval = 0
    private var lastIdleActionId: String = ""

    // Periodic rest reminder scheduler (smart idle/sleep reset + polite defer)
    private var restReminderScheduler: PetRestReminderScheduler
    private var lastRestIdleProbeUptime: TimeInterval = 0
    private var cachedUserIdleSeconds: TimeInterval = 0
    private var wakeObserver: NSObjectProtocol?
    private var restTimerDrawerOpen = false
    private var lastRenderedRestCountdownSecond: Int = -2
    private var restPreviewCycleCounter: Int = 0

    // Aggressive center-stage rest choreography & centered break countdown popup
    private var centerStageChoreographer = PetCenterStageChoreographer()
    private var centerStageLayout: PetCenterStageLayout? = nil
    private var centerStageActiveChoice: PetCenterStageActionChoice = .standard(.waving)
    private var centerStageResolvedStyle: PetRestReminderStyle = .tsundere
    private var centerStageTone: PetStatusTone = .restTsundere
    private var centerStageMessage: String = ""
    private var centerStageCanvasExpanded: Bool = false
    private var isHighFrameRateLoop: Bool = false
    private lazy var restBreakPopup: RestBreakPopupController = RestBreakPopupController(
        callbacks: RestBreakPopupController.Callbacks(
            onSelectDurationMinutes: { [weak self] mins in
                self?.selectLiveBreakDuration(minutes: mins)
            },
            onExtendOneMinute: { [weak self] in
                self?.extendLiveBreak(bySeconds: 60)
            },
            onTogglePause: { [weak self] in
                self?.toggleLiveBreakPause()
            },
            onSnooze: { [weak self] mins in
                self?.dismissCenterStageBreak(snoozeMinutes: mins)
            },
            onFinishOrSkip: { [weak self] in
                self?.dismissCenterStageBreak(snoozeMinutes: nil)
            }
        )
    )

    // Screen anchor for keeping the pet's feet completely stationary when dock/bubbles expand or collapse
    private var savedAnchorPoint: NSPoint?

    private var collapsed: Bool
    private var markerInputOpen = false
    private var selectedMode: RecordingMode = .dual
    private var snapshot: RecordingSnapshot
    private var previousApp: NSRunningApplication?
    private var clipCount: Int = 0
    private var mailUnreadCount: Int = 0
    private var latestMail: MailBadgeMessage?
    private var activeMailAlert: MailNotice?
    private var isMarkingMailRead = false
    private var mailAlertDismissWork: DispatchWorkItem?
    private var activeAgentSessionKey: String = ""
    private var activeStatusBubbleText: String = ""
    private var activeStatusBubbleTone: PetStatusTone = .neutral

    private let dragPolicy = DockPressDragPolicy()
    private var isTrackingInteraction = false
    private var pendingResizeAfterTracking = false
    private var activeDropHint: String?
    private var dropHintWidthConstraint: NSLayoutConstraint?
    private var mailAlertSnippetWidthConstraint: NSLayoutConstraint?
    private let mailContextMenu = NSMenu(title: "邮件")
    private let petContextMenu = NSMenu(title: "桌面宠物")

    // Main dock controls
    private let mainStack = NSStackView()
    private let collapseBtn = DockPillButton()
    private let classicBrandBadge = NSTextField(labelWithString: "Lib")
    private let recDotView = NSView()

    // Compact pet hover micro-controls (shown cleanly under pet feet on hover when collapsed)
    private let petQuickLauncherBtn = DockPillButton()
    private let petQuickChatBtn = DockPillButton()
    private let petQuickNoteBtn = DockPillButton()
    private let petQuickRecBtn = DockPillButton()
    private let petQuickMailBtn = DockPillButton()
    private let petQuickRestBtn = DockPillButton()
    private let petQuickExpandBtn = DockPillButton()

    // Idle recording controls (expanded)
    private let startRecBtn = DockPillButton()
    private let modeBtn = DockPillButton()

    // Active recording controls
    private let stopRecBtn = DockPillButton()
    private let pauseRecBtn = DockPillButton()
    private let timerLabel = NSTextField(labelWithString: "00:00")
    private let micMeter = LevelBarView(label: "麦")
    private let sysMeter = LevelBarView(label: "系")
    private let markerBtn = DockPillButton()

    // Navigation + Quick Launcher + Quick Chat + Mail controls
    private let collapsedLauncherBtn = DockPillButton()
    private let collapsedQuickChatBtn = DockPillButton()
    private let collapsedQuickNoteBtn = DockPillButton()
    private let collapsedMailBtn = DockPillButton()
    private let openMeetingBtn = DockPillButton()
    private let dividerA = NSView()
    private let launcherBtn = DockPillButton()
    private let quickChatBtn = DockPillButton()
    private let quickNoteBtn = DockPillButton()
    private let restTimerBtn = DockPillButton()
    private let mailBtn = DockPillButton()

    // Expandable inline new-mail notification strip
    private let mailAlertRow = NSStackView()
    private let mailAlertDivider = NSView()
    private let mailAlertTopRow = NSStackView()
    private let mailAlertBadgeLabel = NSTextField(labelWithString: " 新邮件 ")
    private let mailAlertContentBtn = DockPillButton()
    private let mailAlertMarkReadBtn = DockPillButton()
    private let mailAlertOpenBtn = DockPillButton()
    private let mailAlertDismissBtn = DockPillButton()
    private let mailAlertSnippetBtn = DockPillButton()

    // Expandable inline file/path drop hint strip
    private let dropHintRow = NSStackView()
    private let dropHintIcon = NSImageView()
    private let dropHintLabel = NSTextField(labelWithString: "")

    // Expandable inline marker input row
    private let markerRow = NSStackView()
    private let markerField = NSTextField()
    private let markerSendBtn = DockPillButton()
    private let markerCancelBtn = DockPillButton()

    // Expandable inline rest countdown drawer (quick presets, custom minutes, live countdown & style toggle)
    private let restTimerRow = NSStackView()
    private let restTimerDivider = NSView()
    private let restTimerTopRow = NSStackView()
    private let restTimerStatusBadge = NSTextField(labelWithString: " ⏱ 45:00 ")
    private var restTimerPresetBtns: [(minutes: Int, button: DockPillButton)] = []
    private let restTimerField = NSTextField(string: "")
    private let restTimerUnitLabel = NSTextField(labelWithString: "分")
    private let restTimerStartBtn = DockPillButton()
    private let restTimerToggleBtn = DockPillButton()
    private let restTimerCloseBtn = DockPillButton()
    private let restTimerStyleRow = NSStackView()
    private let restTimerStyleLabel = NSTextField(labelWithString: "提醒风格")
    private var restTimerStyleBtns: [(style: PetRestReminderStyle, button: DockPillButton)] = []
    private let restTimerPreviewBtn = DockPillButton()
    private let restTimerSnoozeBtn = DockPillButton()
    private let restTimerModeRow = NSStackView()
    private let restTimerModeLabel = NSTextField(labelWithString: "提醒模式")
    private var restTimerModeBtns: [(mode: PetRestReminderMode, button: DockPillButton)] = []
    private let restTimerBreakLabel = NSTextField(labelWithString: "休息")
    private var restTimerBreakBtns: [(minutes: Int, button: DockPillButton)] = []

    var isVisible: Bool { panel.isVisible }
    var currentFrame: NSRect { panel.frame }
    var currentPetPreference: PetPreference { petPref }
    var availablePets: [PetPackage] { petCatalog }
    var activePet: PetPackage? { petSpriteView.loadedPackage }
    var currentAgentActivity: PetAgentActivity { petStateController.agentActivity }
    var currentDockedEdge: PetDockedEdge { dockedEdge }
    var isCenterStageBreakActive: Bool { centerStageChoreographer.isActive }
    var centerStageBreakRemainingSeconds: Int? {
        guard centerStageChoreographer.isActive else { return nil }
        return max(0, Int(ceil(centerStageChoreographer.breakRemainingSeconds)))
    }
    var restReminderRemainingSeconds: Int? {
        guard petPref.enabled,
              let rem = restReminderScheduler.remainingSeconds(now: ProcessInfo.processInfo.systemUptime) else {
            return nil
        }
        return Int(ceil(rem))
    }

    init(
        initialSnapshot: RecordingSnapshot,
        petPreference: PetPreference,
        petCatalog: [PetPackage],
        callbacks: Callbacks
    ) {
        self.snapshot = initialSnapshot
        self.petPref = petPreference
        self.petCatalog = petCatalog
        self.callbacks = callbacks
        self.restReminderScheduler = PetRestReminderScheduler(
            enabled: petPreference.restReminderEnabled,
            intervalMinutes: petPreference.restReminderIntervalMinutes
        )
        // When pet mode is active on first launch, default to collapsed clean companion if user never saved a preference
        if UserDefaults.standard.object(forKey: Self.collapsedDefaultsKey) == nil {
            self.collapsed = petPreference.enabled
        } else {
            self.collapsed = UserDefaults.standard.bool(forKey: Self.collapsedDefaultsKey)
        }

        let initRect = NSRect(x: 120, y: 120, width: 128, height: 124)
        self.panel = DockPanel(
            contentRect: initRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        self.containerView = DropContainerView(frame: initRect)

        let initBubbleRect = NSRect(x: 120, y: 260, width: 220, height: 64)
        self.bubblePanel = DockPanel(
            contentRect: initBubbleRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        self.bubbleContainerView = DropContainerView(frame: initBubbleRect)

        super.init()

        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        // Hardware-accelerated CALayer shadow on glass surfaces + soft contact shadow under pet
        // prevents WindowServer shadow-recomputation flicker during sprite frame animation.
        panel.hasShadow = false
        panel.isMovableByWindowBackground = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.delegate = self
        panel.onLeftMouseDown = { [weak self] event in
            self?.handleLeftMouseDown(event) ?? false
        }

        bubblePanel.isFloatingPanel = true
        bubblePanel.level = .floating
        bubblePanel.hidesOnDeactivate = false
        bubblePanel.isReleasedWhenClosed = false
        bubblePanel.isOpaque = false
        bubblePanel.backgroundColor = .clear
        bubblePanel.hasShadow = false
        bubblePanel.isMovableByWindowBackground = false
        bubblePanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

        containerView.wantsLayer = true
        containerView.layer?.backgroundColor = NSColor.clear.cgColor
        containerView.interactiveRegions = { [weak self] in
            guard let self else { return [] }
            var regions: [NSView] = []
            if !self.petStageContainer.isHidden { regions.append(self.petStageContainer) }
            if !self.petPref.enabled && !self.dockGlassSurface.isHidden { regions.append(self.dockGlassSurface) }
            return regions
        }
        containerView.onDragEntered = { [weak self] info in self?.handleDragEntered(info) ?? [] }
        containerView.onDragUpdated = { [weak self] info in self?.handleDragUpdated(info) ?? [] }
        containerView.onDragExited = { [weak self] in self?.clearDropHoverState() }
        containerView.onPerformDrop = { [weak self] info in self?.handlePerformDrop(info) ?? false }

        bubbleContainerView.wantsLayer = true
        bubbleContainerView.layer?.backgroundColor = NSColor.clear.cgColor
        bubbleContainerView.interactiveRegions = { [weak self] in
            guard let self, self.petPref.enabled, !self.dockGlassSurface.isHidden else { return [] }
            return [self.dockGlassSurface]
        }
        bubbleContainerView.onDragEntered = { [weak self] info in self?.handleDragEntered(info) ?? [] }
        bubbleContainerView.onDragUpdated = { [weak self] info in self?.handleDragUpdated(info) ?? [] }
        bubbleContainerView.onDragExited = { [weak self] in self?.clearDropHoverState() }
        bubbleContainerView.onPerformDrop = { [weak self] info in self?.handlePerformDrop(info) ?? false }

        panel.contentView = containerView
        bubblePanel.contentView = bubbleContainerView

        setupControls()
        syncSurfaceHost(petMode: petPreference.enabled)
        if petPreference.enabled && petPreference.edgeSnapEnabled {
            dockedEdge = PetDockedEdge.parse(UserDefaults.standard.string(forKey: Self.dockedEdgeDefaultsKey) ?? "")
        }
        loadSelectedPet()
        restorePositionOrDefault()
        refreshLayout(forceResize: true)

        let now = ProcessInfo.processInfo.systemUptime
        restReminderScheduler.configure(
            enabled: petPreference.restReminderEnabled,
            intervalMinutes: petPreference.restReminderIntervalMinutes,
            now: now
        )
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            self.restReminderScheduler.reset(now: ProcessInfo.processInfo.systemUptime)
        }
    }

    deinit {
        if let wakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver)
        }
        animationTimer?.invalidate()
        hoverExitWork?.cancel()
        mailAlertDismissWork?.cancel()
    }

    // MARK: - View Hierarchy Setup

    private func makeDivider() -> NSView {
        let v = NSView()
        v.wantsLayer = true
        v.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.38).cgColor
        v.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            v.widthAnchor.constraint(equalToConstant: 1),
            v.heightAnchor.constraint(equalToConstant: 15),
        ])
        return v
    }

    private func setupControls() {
        outerStack.orientation = .vertical
        outerStack.alignment = .centerX
        outerStack.spacing = 2
        // Outer padding gives CALayer shadows generous room without clipping while remaining click-through
        outerStack.edgeInsets = NSEdgeInsets(top: 10, left: 16, bottom: 14, right: 16)
        outerStack.translatesAutoresizingMaskIntoConstraints = false
        containerView.addSubview(outerStack)
        NSLayoutConstraint.activate([
            outerStack.leadingAnchor.constraint(equalTo: containerView.leadingAnchor),
            outerStack.trailingAnchor.constraint(equalTo: containerView.trailingAnchor),
            outerStack.topAnchor.constraint(equalTo: containerView.topAnchor),
            outerStack.bottomAnchor.constraint(equalTo: containerView.bottomAnchor),
        ])

        // 1. Live status line displayed cleanly inside the character's dialogue speech bubble
        statusBubbleRow.orientation = .horizontal
        statusBubbleRow.alignment = .centerY
        statusBubbleRow.spacing = 6
        statusBubbleRow.edgeInsets = NSEdgeInsets(top: 1, left: 2, bottom: 1, right: 2)
        statusBubbleRow.translatesAutoresizingMaskIntoConstraints = false

        statusBubbleDot.wantsLayer = true
        statusBubbleDot.layer?.cornerRadius = 3.5
        statusBubbleDot.layer?.backgroundColor = NSColor.silingCrimson.cgColor
        statusBubbleDot.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            statusBubbleDot.widthAnchor.constraint(equalToConstant: 7),
            statusBubbleDot.heightAnchor.constraint(equalToConstant: 7),
        ])

        statusBubbleBtn.configure(title: "", tooltip: "点击在 Agent 工作台查看详情", style: .flatText, height: 19, horizontalPadding: 2)
        statusBubbleBtn.font = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
        statusBubbleBtn.contentTintColor = .labelColor
        statusBubbleBtn.target = self
        statusBubbleBtn.action = #selector(statusBubbleClickedAction)

        statusBubbleRow.addArrangedSubview(statusBubbleDot)
        statusBubbleRow.addArrangedSubview(statusBubbleBtn)
        statusBubbleRow.isHidden = true

        statusBubbleDivider.wantsLayer = true
        statusBubbleDivider.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.28).cgColor
        statusBubbleDivider.translatesAutoresizingMaskIntoConstraints = false
        statusBubbleDivider.heightAnchor.constraint(equalToConstant: 1).isActive = true
        statusBubbleDivider.isHidden = true

        // 2. Frameless pet sprite stage + optional floating unread mail badge on shoulder
        petStageContainer.wantsLayer = true
        petStageContainer.layer?.backgroundColor = NSColor.clear.cgColor
        petStageContainer.translatesAutoresizingMaskIntoConstraints = false

        petSpriteView.translatesAutoresizingMaskIntoConstraints = false
        petSpriteView.toolTip = "悬停呼出角色功能对话框（离开 2 秒自动收起）· 拖到屏幕左右边缘自动吸附 · 拖入文件即可剪藏 · 右键打开动作菜单"
        petSpriteView.onRightClick = { [weak self] event in
            self?.presentPetContextMenu(event: event)
        }
        petStageContainer.addSubview(petSpriteView)

        petFloatingMailBadge.configure(
            title: "1",
            symbol: "envelope.fill",
            symbolSize: 9.5,
            tooltip: "有未读邮件，点击展开预览或一键设为已读",
            style: .pillBadge(.silingCrimson),
            height: 20,
            horizontalPadding: 6
        )
        petFloatingMailBadge.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .bold)
        petFloatingMailBadge.target = self
        petFloatingMailBadge.action = #selector(mailBadgeButtonAction)
        petFloatingMailBadge.menu = mailContextMenu
        petFloatingMailBadge.translatesAutoresizingMaskIntoConstraints = false
        petFloatingMailBadge.isHidden = true
        petStageContainer.addSubview(petFloatingMailBadge)

        let ptSize = petPref.size.pointSize
        let pw = petSpriteView.widthAnchor.constraint(equalToConstant: ptSize.width)
        let ph = petSpriteView.heightAnchor.constraint(equalToConstant: ptSize.height)
        petWidthConstraint = pw
        petHeightConstraint = ph

        NSLayoutConstraint.activate([
            pw,
            ph,
            petSpriteView.leadingAnchor.constraint(equalTo: petStageContainer.leadingAnchor, constant: 4),
            petSpriteView.trailingAnchor.constraint(equalTo: petStageContainer.trailingAnchor, constant: -4),
            petSpriteView.topAnchor.constraint(equalTo: petStageContainer.topAnchor),
            petSpriteView.bottomAnchor.constraint(equalTo: petStageContainer.bottomAnchor),
            petFloatingMailBadge.topAnchor.constraint(equalTo: petStageContainer.topAnchor, constant: 4),
            petFloatingMailBadge.trailingAnchor.constraint(equalTo: petStageContainer.trailingAnchor, constant: 2),
        ])

        // 3. Frosted glass character dialogue bubble / classic dock surface
        dockGlassSurface.cornerRadius = 16
        dockGlassSurface.translatesAutoresizingMaskIntoConstraints = false

        dockRootStack.orientation = .vertical
        dockRootStack.alignment = .leading
        dockRootStack.spacing = 6
        dockRootStack.edgeInsets = NSEdgeInsets(top: 6, left: 8, bottom: 6, right: 8)
        dockRootStack.translatesAutoresizingMaskIntoConstraints = false
        dockGlassSurface.contentContainer.addSubview(dockRootStack)
        NSLayoutConstraint.activate([
            dockRootStack.leadingAnchor.constraint(equalTo: dockGlassSurface.contentContainer.leadingAnchor),
            dockRootStack.trailingAnchor.constraint(equalTo: dockGlassSurface.contentContainer.trailingAnchor),
            dockRootStack.topAnchor.constraint(equalTo: dockGlassSurface.contentContainer.topAnchor),
            dockRootStack.bottomAnchor.constraint(equalTo: dockGlassSurface.contentContainer.bottomAnchor),
        ])

        mainStack.orientation = .horizontal
        mainStack.alignment = .centerY
        mainStack.spacing = 4
        mainStack.translatesAutoresizingMaskIntoConstraints = false

        // Collapse / Expand handle
        collapseBtn.configure(
            title: "",
            symbol: "chevron.up",
            symbolSize: 11,
            tooltip: "收起/展开悬浮工具栏 · 长按或拖动任意位置移动",
            style: .ghost,
            height: 26,
            horizontalPadding: 6
        )
        collapseBtn.target = self
        collapseBtn.action = #selector(toggleCollapseAction)

        recDotView.wantsLayer = true
        recDotView.layer?.cornerRadius = 4
        recDotView.layer?.backgroundColor = NSColor.systemRed.cgColor
        recDotView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            recDotView.widthAnchor.constraint(equalToConstant: 8),
            recDotView.heightAnchor.constraint(equalToConstant: 8),
        ])

        classicBrandBadge.font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold)
        classicBrandBadge.textColor = .labelColor
        classicBrandBadge.toolTip = "短按展开悬浮栏 · 长按或拖动移动 · 拖入文档/链接即可剪藏"

        // Compact Pet Hover Micro-Bar controls (shown right beneath her boots on hover in collapsed pet mode)
        petQuickLauncherBtn.configure(
            title: "",
            symbol: "magnifyingglass",
            symbolSize: 11,
            tooltip: "快捷启动器：检索应用 / 本地文件 / 剪贴板（⌥Space）",
            style: .softAccent(.silingCrimson),
            height: 24,
            horizontalPadding: 5
        )
        petQuickLauncherBtn.target = self
        petQuickLauncherBtn.action = #selector(openLauncherAction)

        petQuickChatBtn.configure(
            title: "随心聊",
            symbol: "sparkles",
            symbolSize: 11,
            tooltip: "打开随心聊浮窗（不附带上下文）· 划词后按 ⌥S 可带选区提问",
            style: .softAccent(.systemPurple),
            height: 24,
            horizontalPadding: 7
        )
        petQuickChatBtn.target = self
        petQuickChatBtn.action = #selector(openQuickChatAction)

        petQuickNoteBtn.configure(
            title: "",
            symbol: "square.and.pencil",
            symbolSize: 11,
            tooltip: "打开随手记浮窗（⌥N）：多标签临时草稿，热退出自动保存",
            style: .softAccent(.systemOrange),
            height: 24,
            horizontalPadding: 5
        )
        petQuickNoteBtn.target = self
        petQuickNoteBtn.action = #selector(openQuickNoteAction)

        petQuickRecBtn.configure(
            title: "",
            symbol: "record.circle.fill",
            symbolSize: 11.5,
            tooltip: "开始会议双轨录音",
            style: .softAccent(.systemRed),
            height: 24,
            horizontalPadding: 5
        )
        petQuickRecBtn.target = self
        petQuickRecBtn.action = #selector(startRecAction)

        petQuickMailBtn.configure(
            title: "",
            symbol: "envelope",
            symbolSize: 11,
            tooltip: "查看邮件 / 未读预览",
            style: .ghost,
            height: 24,
            horizontalPadding: 5
        )
        petQuickMailBtn.target = self
        petQuickMailBtn.action = #selector(mailBadgeButtonAction)
        petQuickMailBtn.menu = mailContextMenu

        petQuickRestBtn.configure(
            title: "",
            symbol: "timer",
            symbolSize: 11,
            tooltip: "设置休息提醒倒计时与提醒风格",
            style: .ghost,
            height: 24,
            horizontalPadding: 5
        )
        petQuickRestBtn.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold)
        petQuickRestBtn.target = self
        petQuickRestBtn.action = #selector(toggleRestTimerDrawerAction)

        petQuickExpandBtn.configure(
            title: "",
            symbol: "ellipsis",
            symbolSize: 11,
            tooltip: "展开完整工具栏",
            style: .ghost,
            height: 24,
            horizontalPadding: 5
        )
        petQuickExpandBtn.target = self
        petQuickExpandBtn.action = #selector(toggleCollapseAction)

        // Expanded primary hero: Quick Launcher + Quick Chat
        launcherBtn.configure(
            title: "检索",
            symbol: "magnifyingglass",
            symbolSize: 11.5,
            tooltip: "打开快捷启动器：检索应用 / 本地文件 / 剪贴板历史（⌥Space）",
            style: .softAccent(.silingCrimson),
            height: 26,
            horizontalPadding: 8
        )
        launcherBtn.target = self
        launcherBtn.action = #selector(openLauncherAction)

        collapsedLauncherBtn.configure(
            title: "",
            symbol: "magnifyingglass",
            symbolSize: 11.5,
            tooltip: "打开快捷启动器：检索应用 / 本地文件 / 剪贴板历史（⌥Space）",
            style: .softAccent(.silingCrimson),
            height: 24,
            horizontalPadding: 5
        )
        collapsedLauncherBtn.target = self
        collapsedLauncherBtn.action = #selector(openLauncherAction)

        quickChatBtn.configure(
            title: "随心聊",
            symbol: "sparkles",
            symbolSize: 11.5,
            tooltip: "打开随心聊浮窗（不附带上下文）· 划词后按 ⌥S 可带选区提问",
            style: .softAccent(.systemPurple),
            height: 26,
            horizontalPadding: 8
        )
        quickChatBtn.target = self
        quickChatBtn.action = #selector(openQuickChatAction)

        collapsedQuickChatBtn.configure(
            title: "",
            symbol: "sparkles",
            symbolSize: 11.5,
            tooltip: "打开随心聊浮窗（不附带上下文）· 划词后按 ⌥S 可带选区提问",
            style: .softAccent(.systemPurple),
            height: 24,
            horizontalPadding: 5
        )
        collapsedQuickChatBtn.target = self
        collapsedQuickChatBtn.action = #selector(openQuickChatAction)

        quickNoteBtn.configure(
            title: "随手记",
            symbol: "square.and.pencil",
            symbolSize: 11.5,
            tooltip: "打开随手记浮窗（⌥N）：类似 VS Code 临时页，热退出自动保存",
            style: .softAccent(.systemOrange),
            height: 26,
            horizontalPadding: 8
        )
        quickNoteBtn.target = self
        quickNoteBtn.action = #selector(openQuickNoteAction)

        collapsedQuickNoteBtn.configure(
            title: "",
            symbol: "square.and.pencil",
            symbolSize: 11.5,
            tooltip: "打开随手记浮窗（⌥N）：类似 VS Code 临时页，热退出自动保存",
            style: .softAccent(.systemOrange),
            height: 24,
            horizontalPadding: 5
        )
        collapsedQuickNoteBtn.target = self
        collapsedQuickNoteBtn.action = #selector(openQuickNoteAction)

        // Recording idle buttons
        startRecBtn.configure(
            title: "录音",
            symbol: "record.circle.fill",
            symbolSize: 11.5,
            tooltip: "开始后台静默会议录音",
            style: .softAccent(.systemRed),
            height: 26,
            horizontalPadding: 8
        )
        startRecBtn.target = self
        startRecBtn.action = #selector(startRecAction)

        modeBtn.configure(
            title: "双轨",
            tooltip: "点击切换录音轨道模式：双轨(系统+麦) / 仅麦 / 仅系统",
            style: .ghost,
            height: 26,
            horizontalPadding: 6
        )
        modeBtn.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        modeBtn.target = self
        modeBtn.action = #selector(cycleModeAction)

        // Recording active controls
        stopRecBtn.configure(
            title: "停止",
            symbol: "stop.fill",
            symbolSize: 10.5,
            tooltip: "停止录音并归档（插盘直存外置盘）",
            style: .softAccent(.systemRed),
            height: 26,
            horizontalPadding: 8
        )
        stopRecBtn.target = self
        stopRecBtn.action = #selector(stopRecAction)

        pauseRecBtn.configure(
            title: "",
            symbol: "pause.fill",
            symbolSize: 11,
            tooltip: "暂停 / 继续录音",
            style: .ghost,
            height: 26,
            horizontalPadding: 6
        )
        pauseRecBtn.target = self
        pauseRecBtn.action = #selector(pauseRecAction)

        timerLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .semibold)
        timerLabel.textColor = .labelColor

        micMeter.translatesAutoresizingMaskIntoConstraints = false
        sysMeter.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            micMeter.widthAnchor.constraint(equalToConstant: 32),
            micMeter.heightAnchor.constraint(equalToConstant: 18),
            sysMeter.widthAnchor.constraint(equalToConstant: 32),
            sysMeter.heightAnchor.constraint(equalToConstant: 18),
        ])

        markerBtn.configure(
            title: "标记",
            symbol: "flag.fill",
            symbolSize: 10.5,
            tooltip: "给当前录音时间点打一条笔记标记",
            style: .softAccent(.systemOrange),
            height: 26,
            horizontalPadding: 7
        )
        markerBtn.target = self
        markerBtn.action = #selector(toggleMarkerInputAction)

        openMeetingBtn.configure(
            title: "",
            symbol: "waveform",
            symbolSize: 11.5,
            tooltip: "打开 Siling 工作台「会议语音」页",
            style: .ghost,
            height: 26,
            horizontalPadding: 6
        )
        openMeetingBtn.target = self
        openMeetingBtn.action = #selector(openMeetingTabAction)

        dividerA.wantsLayer = true
        dividerA.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.36).cgColor
        dividerA.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            dividerA.widthAnchor.constraint(equalToConstant: 1),
            dividerA.heightAnchor.constraint(equalToConstant: 15),
        ])

        mailContextMenu.delegate = self
        petContextMenu.delegate = self

        collapsedMailBtn.configure(
            title: "1",
            symbol: "envelope.badge.fill",
            symbolSize: 10.5,
            tooltip: "有未读邮件，点击展开预览或设为已读",
            style: .pillBadge(.silingCrimson),
            height: 22,
            horizontalPadding: 7
        )
        collapsedMailBtn.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        collapsedMailBtn.target = self
        collapsedMailBtn.action = #selector(mailBadgeButtonAction)
        collapsedMailBtn.menu = mailContextMenu
        collapsedMailBtn.isHidden = true

        mailBtn.configure(
            title: "",
            symbol: "envelope",
            symbolSize: 11.5,
            tooltip: "打开工作台「邮件」（暂无未读）",
            style: .ghost,
            height: 26,
            horizontalPadding: 6
        )
        mailBtn.target = self
        mailBtn.action = #selector(mailBadgeButtonAction)
        mailBtn.menu = mailContextMenu

        restTimerBtn.configure(
            title: "休息",
            symbol: "timer",
            symbolSize: 11,
            tooltip: "设置休息提醒倒计时与风格（傲娇 / 温柔）",
            style: .ghost,
            height: 26,
            horizontalPadding: 7
        )
        restTimerBtn.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        restTimerBtn.target = self
        restTimerBtn.action = #selector(toggleRestTimerDrawerAction)

        for v: NSView in [
            // Classic collapsed cluster
            recDotView,
            classicBrandBadge,
            collapsedLauncherBtn,
            collapsedQuickChatBtn,
            collapsedQuickNoteBtn,
            collapsedMailBtn,
            // Pet hover compact micro-bar cluster
            petQuickLauncherBtn,
            petQuickChatBtn,
            petQuickNoteBtn,
            petQuickRecBtn,
            petQuickMailBtn,
            petQuickRestBtn,
            petQuickExpandBtn,
            // Expanded bar: Hero Launcher & Chat & Note -> Recording -> Rest Timer -> Mail -> Collapse
            launcherBtn,
            quickChatBtn,
            quickNoteBtn,
            dividerA,
            startRecBtn,
            modeBtn,
            stopRecBtn,
            pauseRecBtn,
            timerLabel,
            micMeter,
            sysMeter,
            markerBtn,
            openMeetingBtn,
            restTimerBtn,
            mailBtn,
            collapseBtn,
        ] {
            mainStack.addArrangedSubview(v)
        }

        // Inline new-mail alert strip
        mailAlertRow.orientation = .vertical
        mailAlertRow.alignment = .leading
        mailAlertRow.spacing = 4
        mailAlertRow.translatesAutoresizingMaskIntoConstraints = false

        mailAlertDivider.wantsLayer = true
        mailAlertDivider.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.32).cgColor
        mailAlertDivider.translatesAutoresizingMaskIntoConstraints = false
        mailAlertDivider.heightAnchor.constraint(equalToConstant: 1).isActive = true

        mailAlertTopRow.orientation = .horizontal
        mailAlertTopRow.alignment = .centerY
        mailAlertTopRow.spacing = 6
        mailAlertTopRow.translatesAutoresizingMaskIntoConstraints = false

        mailAlertBadgeLabel.font = NSFont.systemFont(ofSize: 10.5, weight: .semibold)
        mailAlertBadgeLabel.textColor = .silingCrimson
        mailAlertBadgeLabel.wantsLayer = true
        mailAlertBadgeLabel.layer?.cornerRadius = 6
        mailAlertBadgeLabel.layer?.backgroundColor = NSColor.silingCrimson.withAlphaComponent(0.14).cgColor
        mailAlertBadgeLabel.setContentHuggingPriority(.required, for: .horizontal)
        mailAlertBadgeLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        mailAlertBadgeLabel.translatesAutoresizingMaskIntoConstraints = false
        mailAlertBadgeLabel.heightAnchor.constraint(equalToConstant: 20).isActive = true

        mailAlertContentBtn.configure(title: "新邮件提醒", tooltip: "点击直接打开邮件工作台查看", style: .flatText, height: 22, horizontalPadding: 4)
        mailAlertContentBtn.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        mailAlertContentBtn.contentTintColor = .labelColor
        mailAlertContentBtn.lineBreakMode = .byTruncatingTail
        mailAlertContentBtn.alignment = .left
        mailAlertContentBtn.setContentHuggingPriority(.defaultLow, for: .horizontal)
        mailAlertContentBtn.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        mailAlertContentBtn.widthAnchor.constraint(lessThanOrEqualToConstant: 255).isActive = true
        mailAlertContentBtn.target = self
        mailAlertContentBtn.action = #selector(openMailAction)

        mailAlertMarkReadBtn.configure(
            title: "已读",
            symbol: "checkmark.circle.fill",
            symbolSize: 11,
            tooltip: "将此邮件设为已读并同步远端邮箱（无需打开邮件页）",
            style: .softAccent(.systemGreen),
            height: 23,
            horizontalPadding: 7
        )
        mailAlertMarkReadBtn.target = self
        mailAlertMarkReadBtn.action = #selector(markMailAlertReadAction)

        mailAlertOpenBtn.configure(
            title: "查看",
            tooltip: "在邮件工作台打开此邮件",
            style: .softAccent(.silingCrimson),
            height: 23,
            horizontalPadding: 7
        )
        mailAlertOpenBtn.target = self
        mailAlertOpenBtn.action = #selector(openMailAction)

        mailAlertDismissBtn.configure(
            title: "",
            symbol: "xmark",
            symbolSize: 10,
            tooltip: "仅关闭提醒（保留未读）",
            style: .ghost,
            height: 22,
            horizontalPadding: 5
        )
        mailAlertDismissBtn.target = self
        mailAlertDismissBtn.action = #selector(dismissMailAlertAction)

        mailAlertTopRow.addArrangedSubview(mailAlertBadgeLabel)
        mailAlertTopRow.addArrangedSubview(mailAlertContentBtn)
        mailAlertTopRow.addArrangedSubview(mailAlertMarkReadBtn)
        mailAlertTopRow.addArrangedSubview(mailAlertOpenBtn)
        mailAlertTopRow.addArrangedSubview(mailAlertDismissBtn)

        mailAlertSnippetBtn.configure(title: "", style: .flatText, height: 19, horizontalPadding: 4)
        mailAlertSnippetBtn.font = NSFont.systemFont(ofSize: 11, weight: .regular)
        mailAlertSnippetBtn.lineBreakMode = .byTruncatingTail
        mailAlertSnippetBtn.alignment = .left
        mailAlertSnippetBtn.setContentHuggingPriority(.defaultLow, for: .horizontal)
        mailAlertSnippetBtn.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        mailAlertSnippetBtn.translatesAutoresizingMaskIntoConstraints = false
        let snippetMaxW = mailAlertSnippetBtn.widthAnchor.constraint(lessThanOrEqualToConstant: 440)
        snippetMaxW.isActive = true
        mailAlertSnippetWidthConstraint = snippetMaxW
        mailAlertSnippetBtn.target = self
        mailAlertSnippetBtn.action = #selector(openMailAction)
        mailAlertSnippetBtn.isHidden = true

        mailAlertRow.addArrangedSubview(mailAlertDivider)
        mailAlertRow.addArrangedSubview(mailAlertTopRow)
        mailAlertRow.addArrangedSubview(mailAlertSnippetBtn)
        mailAlertDivider.widthAnchor.constraint(equalTo: mailAlertRow.widthAnchor).isActive = true
        mailAlertRow.isHidden = true

        // Inline marker input row
        markerRow.orientation = .horizontal
        markerRow.alignment = .centerY
        markerRow.spacing = 6
        markerRow.translatesAutoresizingMaskIntoConstraints = false

        markerField.placeholderString = "输入此时刻要点，回车打标记（Esc 取消）…"
        markerField.font = NSFont.systemFont(ofSize: 12)
        markerField.bezelStyle = .roundedBezel
        markerField.delegate = self
        markerField.translatesAutoresizingMaskIntoConstraints = false
        markerField.widthAnchor.constraint(greaterThanOrEqualToConstant: 260).isActive = true

        markerSendBtn.configure(title: "记录", tooltip: "记录时间标记", style: .softAccent(.systemOrange), height: 24, horizontalPadding: 8)
        markerSendBtn.target = self
        markerSendBtn.action = #selector(submitMarkerAction)

        markerCancelBtn.configure(title: "取消", tooltip: "关闭标记输入框", style: .ghost, height: 24, horizontalPadding: 7)
        markerCancelBtn.target = self
        markerCancelBtn.action = #selector(cancelMarkerAction)

        markerRow.addArrangedSubview(markerField)
        markerRow.addArrangedSubview(markerSendBtn)
        markerRow.addArrangedSubview(markerCancelBtn)
        markerRow.isHidden = true

        // Inline rest countdown timer drawer
        restTimerRow.orientation = .vertical
        restTimerRow.alignment = .leading
        restTimerRow.spacing = 5
        restTimerRow.translatesAutoresizingMaskIntoConstraints = false

        restTimerDivider.wantsLayer = true
        restTimerDivider.layer?.backgroundColor = NSColor.separatorColor.withAlphaComponent(0.30).cgColor
        restTimerDivider.translatesAutoresizingMaskIntoConstraints = false
        restTimerDivider.heightAnchor.constraint(equalToConstant: 1).isActive = true

        restTimerTopRow.orientation = .horizontal
        restTimerTopRow.alignment = .centerY
        restTimerTopRow.spacing = 4
        restTimerTopRow.translatesAutoresizingMaskIntoConstraints = false

        restTimerStatusBadge.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        restTimerStatusBadge.textColor = .silingRestTeal
        restTimerStatusBadge.wantsLayer = true
        restTimerStatusBadge.layer?.cornerRadius = 6
        restTimerStatusBadge.layer?.backgroundColor = NSColor.silingRestTeal.withAlphaComponent(0.14).cgColor
        restTimerStatusBadge.translatesAutoresizingMaskIntoConstraints = false
        restTimerStatusBadge.heightAnchor.constraint(equalToConstant: 21).isActive = true
        restTimerTopRow.addArrangedSubview(restTimerStatusBadge)

        restTimerPresetBtns.removeAll()
        for mins in [15, 25, 30, 45, 60] {
            let btn = DockPillButton()
            btn.configure(
                title: "\(mins)分",
                tooltip: "立即开始 \(mins) 分钟休息倒计时",
                style: .ghost,
                height: 22,
                horizontalPadding: 6
            )
            btn.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .medium)
            btn.tag = mins
            btn.target = self
            btn.action = #selector(restTimerQuickPresetAction(_:))
            restTimerPresetBtns.append((mins, btn))
            restTimerTopRow.addArrangedSubview(btn)
        }

        let restNumFormatter = NumberFormatter()
        restNumFormatter.numberStyle = .none
        restNumFormatter.allowsFloats = false
        restNumFormatter.minimum = NSNumber(value: ClipperConfig.minPetRestReminderIntervalMinutes)
        restNumFormatter.maximum = NSNumber(value: ClipperConfig.maxPetRestReminderIntervalMinutes)
        restTimerField.formatter = restNumFormatter
        restTimerField.placeholderString = "\(petPref.restReminderIntervalMinutes)"
        restTimerField.font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        restTimerField.alignment = .right
        restTimerField.controlSize = .small
        restTimerField.bezelStyle = .roundedBezel
        restTimerField.delegate = self
        restTimerField.toolTip = "输入 1–240 分钟自定义倒计时，按回车立即开始"
        restTimerField.translatesAutoresizingMaskIntoConstraints = false
        restTimerField.widthAnchor.constraint(equalToConstant: 42).isActive = true
        restTimerTopRow.addArrangedSubview(restTimerField)

        restTimerUnitLabel.font = NSFont.systemFont(ofSize: 11)
        restTimerUnitLabel.textColor = .secondaryLabelColor
        restTimerTopRow.addArrangedSubview(restTimerUnitLabel)

        restTimerStartBtn.configure(
            title: "开始",
            tooltip: "按输入框分钟数启动或重置休息倒计时",
            style: .softAccent(.silingRestTeal),
            height: 22,
            horizontalPadding: 7
        )
        restTimerStartBtn.target = self
        restTimerStartBtn.action = #selector(applyRestTimerCustomInputAction)
        restTimerTopRow.addArrangedSubview(restTimerStartBtn)

        restTimerToggleBtn.configure(
            title: "暂停",
            tooltip: "开启 / 暂停定时休息提醒",
            style: .ghost,
            height: 22,
            horizontalPadding: 6
        )
        restTimerToggleBtn.target = self
        restTimerToggleBtn.action = #selector(togglePetRestReminderMenuAction)
        restTimerTopRow.addArrangedSubview(restTimerToggleBtn)

        restTimerCloseBtn.configure(
            title: "",
            symbol: "xmark",
            symbolSize: 10,
            tooltip: "收起倒计时设置面板（Esc）",
            style: .ghost,
            height: 22,
            horizontalPadding: 5
        )
        restTimerCloseBtn.target = self
        restTimerCloseBtn.action = #selector(closeRestTimerDrawerAction)
        restTimerTopRow.addArrangedSubview(restTimerCloseBtn)

        restTimerStyleRow.orientation = .horizontal
        restTimerStyleRow.alignment = .centerY
        restTimerStyleRow.spacing = 5
        restTimerStyleRow.translatesAutoresizingMaskIntoConstraints = false

        restTimerStyleLabel.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        restTimerStyleLabel.textColor = .secondaryLabelColor
        restTimerStyleRow.addArrangedSubview(restTimerStyleLabel)

        restTimerStyleBtns.removeAll()
        for style in [PetRestReminderStyle.tsundere, .gentle, .random] {
            let btn = DockPillButton()
            let tip: String
            switch style {
            case .tsundere: tip = "傲娇督促：乐正绫鼓着脸指着你提醒休息"
            case .gentle: tip = "温柔端茶：乐正绫端着热茶温柔提醒休息"
            case .random: tip = "随机轮换：傲娇与温柔两种风格交替登场"
            }
            btn.configure(
                title: style.label,
                tooltip: tip,
                style: .ghost,
                height: 21,
                horizontalPadding: 7
            )
            btn.font = NSFont.systemFont(ofSize: 10.5, weight: .medium)
            btn.target = self
            btn.action = #selector(selectRestStyleFromDrawerAction(_:))
            restTimerStyleBtns.append((style, btn))
            restTimerStyleRow.addArrangedSubview(btn)
        }

        restTimerPreviewBtn.configure(
            title: "试看",
            symbol: "play.fill",
            symbolSize: 9.5,
            tooltip: "立即播放当前风格的提醒休息动画",
            style: .ghost,
            height: 21,
            horizontalPadding: 7
        )
        restTimerPreviewBtn.target = self
        restTimerPreviewBtn.action = #selector(previewPetRestReminderMenuAction)
        restTimerStyleRow.addArrangedSubview(restTimerPreviewBtn)

        restTimerSnoozeBtn.configure(
            title: "+5分",
            tooltip: "临时延后 5 分钟后再提醒",
            style: .ghost,
            height: 21,
            horizontalPadding: 6
        )
        restTimerSnoozeBtn.target = self
        restTimerSnoozeBtn.action = #selector(snoozePetRestReminderMenuAction)
        restTimerStyleRow.addArrangedSubview(restTimerSnoozeBtn)

        restTimerModeRow.orientation = .horizontal
        restTimerModeRow.alignment = .centerY
        restTimerModeRow.spacing = 5
        restTimerModeRow.translatesAutoresizingMaskIntoConstraints = false

        restTimerModeLabel.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        restTimerModeLabel.textColor = .secondaryLabelColor
        restTimerModeRow.addArrangedSubview(restTimerModeLabel)

        restTimerModeBtns.removeAll()
        for mode in [PetRestReminderMode.bubble, .aggressive] {
            let btn = DockPillButton()
            let tip = (mode == .aggressive)
                ? "居中督促：桌宠经动画过渡来到桌面中央执行提醒动作，并展开休息倒计时弹窗"
                : "轻量气泡：桌宠在原位播放动画并弹出提示气泡"
            btn.configure(
                title: mode.label,
                tooltip: tip,
                style: .ghost,
                height: 21,
                horizontalPadding: 7
            )
            btn.font = NSFont.systemFont(ofSize: 10.5, weight: .medium)
            btn.target = self
            btn.action = #selector(selectRestModeFromDrawerAction(_:))
            restTimerModeBtns.append((mode, btn))
            restTimerModeRow.addArrangedSubview(btn)
        }

        restTimerBreakLabel.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        restTimerBreakLabel.textColor = .secondaryLabelColor
        restTimerModeRow.addArrangedSubview(restTimerBreakLabel)

        restTimerBreakBtns.removeAll()
        for mins in [3, 5, 10] {
            let btn = DockPillButton()
            btn.configure(
                title: "\(mins)分",
                tooltip: "设置居中休息弹窗的默认倒计时为 \(mins) 分钟",
                style: .ghost,
                height: 21,
                horizontalPadding: 6
            )
            btn.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .medium)
            btn.tag = mins
            btn.target = self
            btn.action = #selector(selectRestBreakDurationFromDrawerAction(_:))
            restTimerBreakBtns.append((mins, btn))
            restTimerModeRow.addArrangedSubview(btn)
        }

        restTimerRow.addArrangedSubview(restTimerDivider)
        restTimerRow.addArrangedSubview(restTimerTopRow)
        restTimerRow.addArrangedSubview(restTimerStyleRow)
        restTimerRow.addArrangedSubview(restTimerModeRow)
        restTimerDivider.widthAnchor.constraint(equalTo: restTimerRow.widthAnchor).isActive = true
        restTimerRow.isHidden = true

        // Inline drop hover hint strip
        dropHintRow.orientation = .horizontal
        dropHintRow.alignment = .centerY
        dropHintRow.spacing = 6
        dropHintRow.translatesAutoresizingMaskIntoConstraints = false

        if let dropImg = NSImage(systemSymbolName: "tray.and.arrow.down.fill", accessibilityDescription: "拖入剪藏") {
            dropImg.isTemplate = true
            dropHintIcon.image = dropImg
        }
        dropHintIcon.contentTintColor = .systemTeal
        dropHintIcon.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            dropHintIcon.widthAnchor.constraint(equalToConstant: 14),
            dropHintIcon.heightAnchor.constraint(equalToConstant: 14),
        ])

        dropHintLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        dropHintLabel.textColor = .labelColor
        dropHintLabel.lineBreakMode = .byTruncatingMiddle
        dropHintLabel.maximumNumberOfLines = 1
        dropHintLabel.translatesAutoresizingMaskIntoConstraints = false
        let hintMaxW = dropHintLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 240)
        hintMaxW.isActive = true
        dropHintWidthConstraint = hintMaxW

        dropHintRow.addArrangedSubview(dropHintIcon)
        dropHintRow.addArrangedSubview(dropHintLabel)
        dropHintRow.isHidden = true

        dockRootStack.addArrangedSubview(statusBubbleRow)
        dockRootStack.addArrangedSubview(statusBubbleDivider)
        dockRootStack.addArrangedSubview(mainStack)
        dockRootStack.addArrangedSubview(dropHintRow)
        dockRootStack.addArrangedSubview(mailAlertRow)
        dockRootStack.addArrangedSubview(markerRow)
        dockRootStack.addArrangedSubview(restTimerRow)
        statusBubbleDivider.widthAnchor.constraint(equalTo: dockRootStack.widthAnchor, constant: -16).isActive = true

        outerStack.addArrangedSubview(petStageContainer)
    }

    private var speechBubbleHostPanel: DockPanel {
        petPref.enabled ? bubblePanel : panel
    }

    /// Hosts `dockGlassSurface` in the decoupled `bubblePanel` during Pet Mode (so the pet window
    /// stays fixed-size and is NEVER pushed away from screen edges), or directly in `panel` in Classic Mode.
    private func syncSurfaceHost(petMode: Bool) {
        guard isDockHostedInBubblePanel != petMode else { return }
        isDockHostedInBubblePanel = petMode

        if dockGlassSurface.superview === outerStack {
            outerStack.removeArrangedSubview(dockGlassSurface)
        }
        dockGlassSurface.removeFromSuperview()

        if petMode {
            outerStack.edgeInsets = NSEdgeInsets(top: 6, left: 8, bottom: 6, right: 8)
            bubbleContainerView.addSubview(dockGlassSurface)
            NSLayoutConstraint.activate([
                dockGlassSurface.leadingAnchor.constraint(equalTo: bubbleContainerView.leadingAnchor, constant: bubbleShadowPad),
                dockGlassSurface.trailingAnchor.constraint(equalTo: bubbleContainerView.trailingAnchor, constant: -bubbleShadowPad),
                dockGlassSurface.topAnchor.constraint(equalTo: bubbleContainerView.topAnchor, constant: bubbleShadowPad),
                dockGlassSurface.bottomAnchor.constraint(equalTo: bubbleContainerView.bottomAnchor, constant: -bubbleShadowPad),
            ])
        } else {
            hideBubblePanel(animated: false)
            dockGlassSurface.setSpeechTail(edge: nil, offset: 0)
            outerStack.edgeInsets = NSEdgeInsets(top: 10, left: 16, bottom: 14, right: 16)
            outerStack.addArrangedSubview(dockGlassSurface)
        }
    }

    // MARK: - Pet Loading & Animation Loop

    private func loadSelectedPet() {
        if let pkg = PetCatalog.resolvePet(id: petPref.petId, in: petCatalog) {
            petPref.petId = pkg.id
            _ = petSpriteView.load(package: pkg)
            petStateController.availableExtraActions = pkg.extraActions
            if dockedEdge != .none && (!petPref.enabled || !petPref.edgeSnapEnabled || pkg.dockAction(for: dockedEdge) == nil) {
                dockedEdge = .none
                UserDefaults.standard.set(PetDockedEdge.none.rawValue, forKey: Self.dockedEdgeDefaultsKey)
            }
            petStateController.dockedEdge = dockedEdge
        } else {
            petStateController.availableExtraActions = []
            petStateController.dockedEdge = .none
        }
        let ptSize = petPref.size.pointSize
        if centerStageCanvasExpanded {
            let stageMult: CGFloat = 1.44
            petSpriteView.spriteBaseSize = ptSize
            petWidthConstraint?.constant = ceil(ptSize.width * stageMult)
            petHeightConstraint?.constant = ceil(ptSize.height * stageMult)
        } else {
            petSpriteView.spriteBaseSize = nil
            petSpriteView.spriteRenderScale = 1.0
            petWidthConstraint?.constant = ptSize.width
            petHeightConstraint?.constant = ptSize.height
        }
    }

    func updatePetPreference(_ next: PetPreference, catalog nextCatalog: [PetPackage]? = nil) {
        if let nextCatalog {
            petCatalog = nextCatalog
        }
        let wasEnabled = petPref.enabled
        petPref = next
        if !petPref.enabled && centerStageChoreographer.isActive {
            cancelCenterStageImmediately(restoreHomePosition: true)
        }
        if !petPref.roamEnabled {
            petStateController.roamDirection = 0
            roamTargetCenterX = nil
        }
        if !petPref.edgeSnapEnabled && dockedEdge != .none {
            setDockedEdge(.none)
        }
        if !petPref.idleActionsEnabled {
            nextIdleActionUptime = 0
        }
        restReminderScheduler.configure(
            enabled: petPref.restReminderEnabled,
            intervalMinutes: petPref.restReminderIntervalMinutes,
            now: ProcessInfo.processInfo.systemUptime
        )
        loadSelectedPet()
        if !wasEnabled && petPref.enabled && dockedEdge == .none && !centerStageChoreographer.isActive {
            triggerPetReaction(.waving)
        }
        refreshLayout()
        if panel.isVisible && petPref.enabled {
            startAnimationLoop()
        } else if !petPref.enabled {
            stopAnimationLoop()
        }
    }

    func triggerPetReaction(
        _ state: PetAnimationState,
        cycles: Int = 1,
        holdSeconds: TimeInterval = 0,
        statusText: String = "",
        statusTone: PetStatusTone = .neutral,
        allowWhileDocked: Bool = false
    ) {
        guard petPref.enabled else { return }
        if dockedEdge != .none && !allowWhileDocked {
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        petStateController.triggerReaction(
            state,
            cycles: cycles,
            holdSeconds: holdSeconds,
            statusText: statusText,
            statusTone: statusTone,
            now: now
        )
        let frame = petStateController.renderFrame(now: now, supportsLookDirections: petSpriteView.supportsLookDirections)
        petSpriteView.update(frame: frame)
        syncStatusBubble(from: frame)
    }

    @discardableResult
    func triggerExtraAction(
        id actionId: String,
        cycles: Int? = nil,
        statusText: String? = nil,
        statusTone: PetStatusTone = .neutral
    ) -> Bool {
        guard petPref.enabled, let action = activePet?.extraAction(id: actionId) else { return false }
        if action.dockEdge != .none {
            setDockedEdge(action.dockEdge)
            return true
        }
        let restStyle = PetRestReminderScheduler.style(forActionId: action.id)
        let resolvedTone: PetStatusTone = (restStyle != nil && statusTone == .neutral) ? (restStyle!.statusTone) : statusTone
        let resolvedText: String? = (restStyle != nil && statusText == nil)
            ? PetRestReminderScheduler.reminderMessage(
                intervalMinutes: petPref.restReminderIntervalMinutes,
                style: restStyle!,
                sequence: restReminderScheduler.reminderCount
            )
            : statusText
        let now = ProcessInfo.processInfo.systemUptime
        petStateController.triggerExtraAction(
            action,
            cycles: cycles,
            statusText: resolvedText,
            statusTone: resolvedTone,
            now: now
        )
        let frame = petStateController.renderFrame(now: now, supportsLookDirections: petSpriteView.supportsLookDirections)
        petSpriteView.update(frame: frame)
        syncStatusBubble(from: frame)
        return true
    }

    func triggerRestReminder(
        isScheduled: Bool = false,
        styleOverride: PetRestReminderStyle? = nil,
        modeOverride: PetRestReminderMode? = nil
    ) {
        guard petPref.enabled else { return }
        let seq: Int
        if isScheduled {
            seq = max(0, restReminderScheduler.reminderCount - 1)
        } else {
            seq = restPreviewCycleCounter
            restPreviewCycleCounter += 1
        }
        let requestedStyle = styleOverride ?? petPref.restReminderStyle
        let effectiveMode = modeOverride ?? petPref.restReminderMode

        if effectiveMode == .aggressive {
            startAggressiveRestBreak(
                isScheduled: isScheduled,
                requestedStyle: requestedStyle,
                sequence: seq
            )
            return
        }

        let concreteStyle = requestedStyle.resolvedConcrete(sequence: seq)
        let message = PetRestReminderScheduler.reminderMessage(
            intervalMinutes: petPref.restReminderIntervalMinutes,
            style: concreteStyle,
            sequence: seq
        )
        let tone = concreteStyle.statusTone
        if isScheduled {
            NSHapticFeedbackManager.defaultPerformer.perform(.levelChange, performanceTime: .now)
        }
        // Prefer the matching style action; fall back to default rest-reminder, then waving.
        let primaryActionId = concreteStyle.extraActionId
        if triggerExtraAction(
            id: primaryActionId,
            cycles: isScheduled ? 8 : nil,
            statusText: message,
            statusTone: tone
        ) {
            return
        }
        if primaryActionId != PetRestReminderScheduler.defaultActionId,
           triggerExtraAction(
            id: PetRestReminderScheduler.defaultActionId,
            cycles: isScheduled ? 8 : nil,
            statusText: message,
            statusTone: tone
           ) {
            return
        }
        triggerPetReaction(
            .waving,
            cycles: 4,
            holdSeconds: 2.0,
            statusText: message,
            statusTone: tone,
            allowWhileDocked: true
        )
    }

    // MARK: - Aggressive Center-Stage Rest Choreography & Popup

    private func centerStageTargetScreen() -> NSScreen? {
        let mouse = NSEvent.mouseLocation
        if let underMouse = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) {
            return underMouse
        }
        return bestScreen(for: panel.frame) ?? NSScreen.main ?? NSScreen.screens.first
    }

    private func centerStageAccentColor(for tone: PetStatusTone) -> NSColor {
        switch tone {
        case .restTsundere: return .silingTsundereRose
        case .rest: return .silingRestTeal
        default: return .silingTsundereRose
        }
    }

    private func setPanelOrigin(forPetAnchor anchor: CGPoint) {
        containerView.layoutSubtreeIfNeeded()
        let feetInWin = petStageContainer.convert(
            NSPoint(x: petStageContainer.bounds.midX, y: petStageContainer.bounds.minY),
            to: nil
        )
        let nextOrigin = NSPoint(
            x: (anchor.x - feetInWin.x).rounded(),
            y: (anchor.y - feetInWin.y).rounded()
        )
        if panel.frame.origin != nextOrigin {
            panel.setFrameOrigin(nextOrigin)
        }
    }

    private func setCenterStageCanvasExpanded(_ expanded: Bool, keepAnchor anchor: CGPoint) {
        let base = petPref.size.pointSize
        if expanded {
            if !centerStageCanvasExpanded {
                let stageMult: CGFloat = 1.44
                petSpriteView.spriteBaseSize = base
                petSpriteView.spriteRenderScale = centerStageChoreographer.currentScale
                petWidthConstraint?.constant = ceil(base.width * stageMult)
                petHeightConstraint?.constant = ceil(base.height * stageMult)
                centerStageCanvasExpanded = true
                panel.level = .statusBar

                containerView.layoutSubtreeIfNeeded()
                let fitting = containerView.fittingSize
                let newSize = NSSize(width: max(96, ceil(fitting.width)), height: max(46, ceil(fitting.height)))
                panel.setFrame(NSRect(origin: panel.frame.origin, size: newSize), display: false, animate: false)
                containerView.layoutSubtreeIfNeeded()
                setPanelOrigin(forPetAnchor: anchor)
            }
        } else if centerStageCanvasExpanded {
            petSpriteView.spriteBaseSize = nil
            petSpriteView.spriteRenderScale = 1.0
            petSpriteView.centerStageSpotlightAlpha = 0.0
            petWidthConstraint?.constant = base.width
            petHeightConstraint?.constant = base.height
            centerStageCanvasExpanded = false
            panel.level = .floating
            savedAnchorPoint = anchor
            resizeToFit(force: true)
        }
    }

    private func startAggressiveRestBreak(
        isScheduled: Bool,
        requestedStyle: PetRestReminderStyle,
        sequence: Int
    ) {
        if !panel.isVisible {
            show()
        }
        guard petPref.enabled, let screen = centerStageTargetScreen() else { return }

        // Dismiss transient overlays/drawers cleanly so the center-stage scene is crisp & uncluttered
        hoverExitWork?.cancel()
        hoverExitWork = nil
        isPointerHoveringCompanion = false
        roamTargetCenterX = nil
        petStateController.roamDirection = 0
        if restTimerDrawerOpen {
            closeRestTimerDrawer(restoreFocus: false)
        }
        if markerInputOpen {
            closeMarkerInput(restoreFocus: false)
        }
        hideBubblePanel(animated: false)
        petStateController.clearOneShot()

        let resolved = PetRestReminderScheduler.resolveAggressiveAction(
            configuredAction: petPref.restAggressiveAction,
            style: requestedStyle,
            sequence: sequence,
            pet: activePet
        )
        let message = PetRestReminderScheduler.reminderMessage(
            intervalMinutes: petPref.restReminderIntervalMinutes,
            style: resolved.resolvedStyle,
            sequence: sequence
        )
        let layout = PetCenterStageLayout.compute(
            visibleFrame: screen.visibleFrame,
            petBaseSize: petPref.size.pointSize,
            cardSize: RestBreakPopupController.cardSize
        )

        centerStageActiveChoice = resolved.choice
        centerStageResolvedStyle = resolved.resolvedStyle
        centerStageTone = resolved.tone
        centerStageMessage = message
        centerStageLayout = layout

        let currentAnchor = currentPetAnchorOnScreen()
        let currentEdge = dockedEdge
        if currentEdge != .none && !centerStageChoreographer.isActive {
            // Visually release from edge while choreographer remembers `originDockedEdge` for the return trip.
            dockedEdge = .none
            petStateController.dockedEdge = .none
        }

        let wasAlreadyShowingPopup = centerStageChoreographer.isShowingPopup
        let breakSecs = TimeInterval(ClipperConfig.clampRestBreakDurationMinutes(petPref.restBreakDurationMinutes) * 60)

        setCenterStageCanvasExpanded(true, keepAnchor: currentAnchor)
        petSpriteView.centerStageSpotlightColor = centerStageAccentColor(for: resolved.tone)

        centerStageChoreographer.begin(
            originAnchor: currentAnchor,
            originDockedEdge: currentEdge,
            targetAnchor: layout.petTargetAnchor,
            heroScale: layout.heroScale,
            breakDurationSeconds: breakSecs,
            isPreview: !isScheduled
        )

        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
        panel.orderFrontRegardless()

        if wasAlreadyShowingPopup {
            // Re-triggered while already perched at center stage: immediately refresh action & popup!
            applyCenterStagePresentingClip()
            setPanelOrigin(forPetAnchor: layout.petTargetAnchor)
            petSpriteView.spriteRenderScale = layout.heroScale
            petSpriteView.centerStageSpotlightAlpha = 1.0
            presentRestBreakPopup(animated: false)
        } else {
            // Apply initial launch pose right away and switch to silky 60fps loop.
            let initialOut = centerStageChoreographer.step(dt: 0)
            applyCenterStageOutput(initialOut, now: ProcessInfo.processInfo.systemUptime)
        }

        syncAnimationLoopRate()
    }

    private func applyCenterStagePresentingClip() {
        switch centerStageActiveChoice {
        case .extra(let action):
            petStateController.setCenterStageExtra(
                action,
                statusText: "",
                statusTone: centerStageTone,
                liftProgress: 0
            )
        case .standard(let state):
            petStateController.setCenterStageStandard(
                state,
                statusText: "",
                statusTone: centerStageTone,
                liftProgress: 0
            )
        }
    }

    private func presentRestBreakPopup(animated: Bool) {
        guard let layout = centerStageLayout else { return }
        let presentation = RestBreakPopupController.Presentation(
            actionLabel: centerStageActiveChoice.displayLabel,
            workIntervalMinutes: petPref.restReminderIntervalMinutes,
            message: centerStageMessage,
            style: centerStageResolvedStyle,
            actionChoice: centerStageActiveChoice,
            tone: centerStageTone,
            totalSeconds: centerStageChoreographer.breakTotalSeconds,
            remainingSeconds: centerStageChoreographer.breakRemainingSeconds,
            isPreview: centerStageChoreographer.isPreview
        )
        restBreakPopup.show(presentation: presentation, atCardFrame: layout.cardFrame, animated: animated)
        panel.order(.above, relativeTo: restBreakPopup.windowNumber)
    }

    private func stepCenterStage(dt: TimeInterval, now: TimeInterval) {
        guard centerStageChoreographer.isActive else { return }
        let out = centerStageChoreographer.step(dt: dt)
        applyCenterStageOutput(out, now: now)
    }

    private func applyCenterStageOutput(_ out: PetCenterStageStepOutput, now: TimeInterval) {
        if out.didJustFinishReturn {
            let returnAnchor = centerStageChoreographer.originAnchor
            let returnEdge = centerStageChoreographer.originDockedEdge
            let snoozeMins = centerStageChoreographer.snoozeMinutesOnReturn
            let wasPreview = centerStageChoreographer.isPreview

            petStateController.clearCenterStage()
            restBreakPopup.dismiss(animated: false)
            setCenterStageCanvasExpanded(false, keepAnchor: returnAnchor)

            if returnEdge != .none && petPref.edgeSnapEnabled && activePet?.dockAction(for: returnEdge) != nil {
                setDockedEdge(returnEdge, nudgeInwardOnUndock: false)
            } else {
                ensureOnScreen()
                saveAnchorAndOrigin()
                refreshLayout()
            }

            if let snoozeMins {
                restReminderScheduler.snooze(minutes: snoozeMins, now: now)
            } else if !wasPreview {
                restReminderScheduler.reset(now: now)
            }
            updateRestTimerControlsAppearance(force: true)
            syncAnimationLoopRate()
            return
        }

        setPanelOrigin(forPetAnchor: out.anchor)
        petSpriteView.spriteRenderScale = out.scale
        petSpriteView.centerStageSpotlightAlpha = out.spotlightAlpha

        if let motion = out.motionSprite {
            petStateController.setCenterStageStandard(
                motion,
                statusText: "",
                statusTone: .neutral,
                liftProgress: out.liftProgress
            )
        } else {
            applyCenterStagePresentingClip()
        }

        if out.didJustArriveAtCenter {
            NSHapticFeedbackManager.defaultPerformer.perform(.levelChange, performanceTime: .now)
            presentRestBreakPopup(animated: true)
            syncAnimationLoopRate()
        }

        if out.didJustCompleteBreak {
            NSHapticFeedbackManager.defaultPerformer.perform(.levelChange, performanceTime: .now)
            petSpriteView.centerStageSpotlightColor = NSColor(srgbRed: 0.14, green: 0.72, blue: 0.42, alpha: 1.0)
        }

        if out.didJustBeginReturn {
            restBreakPopup.dismiss(animated: true)
            syncAnimationLoopRate()
        }

        if centerStageChoreographer.isShowingPopup && restBreakPopup.isVisible {
            restBreakPopup.updateCountdown(
                remainingSeconds: out.breakRemainingSeconds,
                totalSeconds: out.breakTotalSeconds,
                progress: out.breakProgress,
                isPaused: out.isPaused,
                isCompleted: out.isCompleted,
                autoReturnRemainingSeconds: out.autoReturnRemainingSeconds
            )
            panel.order(.above, relativeTo: restBreakPopup.windowNumber)
        }
    }

    func dismissCenterStageBreak(snoozeMinutes: Int? = nil) {
        guard centerStageChoreographer.isActive else { return }
        restBreakPopup.dismiss(animated: true)
        centerStageChoreographer.beginReturn(snoozeMinutes: snoozeMinutes)
        syncAnimationLoopRate()
    }

    private func selectLiveBreakDuration(minutes: Int) {
        guard centerStageChoreographer.isActive else { return }
        let clamped = ClipperConfig.clampRestBreakDurationMinutes(minutes)
        centerStageChoreographer.setBreakDuration(seconds: TimeInterval(clamped * 60))
        petSpriteView.centerStageSpotlightColor = centerStageAccentColor(for: centerStageTone)
        applyCenterStagePresentingClip()
        restBreakPopup.updateCountdown(
            remainingSeconds: centerStageChoreographer.breakRemainingSeconds,
            totalSeconds: centerStageChoreographer.breakTotalSeconds,
            progress: centerStageChoreographer.breakProgress,
            isPaused: centerStageChoreographer.isPaused,
            isCompleted: false,
            autoReturnRemainingSeconds: 0,
            force: true
        )
    }

    private func extendLiveBreak(bySeconds delta: TimeInterval) {
        guard centerStageChoreographer.isActive else { return }
        centerStageChoreographer.extendBreak(bySeconds: delta)
        petSpriteView.centerStageSpotlightColor = centerStageAccentColor(for: centerStageTone)
        applyCenterStagePresentingClip()
        restBreakPopup.updateCountdown(
            remainingSeconds: centerStageChoreographer.breakRemainingSeconds,
            totalSeconds: centerStageChoreographer.breakTotalSeconds,
            progress: centerStageChoreographer.breakProgress,
            isPaused: centerStageChoreographer.isPaused,
            isCompleted: false,
            autoReturnRemainingSeconds: 0,
            force: true
        )
    }

    private func toggleLiveBreakPause() {
        guard centerStageChoreographer.isActive else { return }
        centerStageChoreographer.togglePause()
        restBreakPopup.updateCountdown(
            remainingSeconds: centerStageChoreographer.breakRemainingSeconds,
            totalSeconds: centerStageChoreographer.breakTotalSeconds,
            progress: centerStageChoreographer.breakProgress,
            isPaused: centerStageChoreographer.isPaused,
            isCompleted: centerStageChoreographer.phase == .completed,
            autoReturnRemainingSeconds: 0,
            force: true
        )
    }

    private func cancelCenterStageImmediately(restoreHomePosition: Bool) {
        guard centerStageChoreographer.isActive || centerStageCanvasExpanded else { return }
        let homeAnchor = centerStageChoreographer.originAnchor
        let homeEdge = centerStageChoreographer.originDockedEdge
        let wasPreview = centerStageChoreographer.isPreview
        let currentAnchor = currentPetAnchorOnScreen()

        centerStageChoreographer.cancelImmediately()
        petStateController.clearCenterStage()
        restBreakPopup.dismiss(animated: false)
        setCenterStageCanvasExpanded(false, keepAnchor: restoreHomePosition ? homeAnchor : currentAnchor)

        if restoreHomePosition && homeEdge != .none && petPref.enabled && petPref.edgeSnapEnabled && activePet?.dockAction(for: homeEdge) != nil {
            setDockedEdge(homeEdge, nudgeInwardOnUndock: false)
        } else if !restoreHomePosition && !wasPreview {
            restReminderScheduler.reset(now: ProcessInfo.processInfo.systemUptime)
        }
        syncAnimationLoopRate()
    }

    func resetRestReminderTimer() {
        restReminderScheduler.reset(now: ProcessInfo.processInfo.systemUptime)
        updateRestTimerControlsAppearance(force: true)
    }

    func snoozeRestReminder(minutes: Int = 5) {
        if centerStageChoreographer.isActive {
            dismissCenterStageBreak(snoozeMinutes: minutes)
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        restReminderScheduler.snooze(minutes: minutes, now: now)
        if activeStatusBubbleTone.isRestReminder {
            stopActivePetAction()
        }
        updateRestTimerControlsAppearance(force: true)
    }

    func openRestTimerDrawer() {
        if !panel.isVisible {
            show()
        }
        if centerStageChoreographer.isActive {
            cancelCenterStageImmediately(restoreHomePosition: true)
        }
        if dockedEdge != .none {
            setDockedEdge(.none)
        }
        if markerInputOpen {
            closeMarkerInput(restoreFocus: false)
        }
        let front = NSWorkspace.shared.frontmostApplication
        previousApp = (front?.bundleIdentifier != Bundle.main.bundleIdentifier) ? front : nil
        restTimerDrawerOpen = true
        restTimerField.stringValue = "\(petPref.restReminderIntervalMinutes)"
        updateRestTimerControlsAppearance(force: true)
        refreshLayout()
        let host = speechBubbleHostPanel
        host.allowsKeyFocus = true
        host.makeKeyAndOrderFront(nil)
        host.makeFirstResponder(restTimerField)
    }

    private func closeRestTimerDrawer(restoreFocus: Bool) {
        guard restTimerDrawerOpen else { return }
        restTimerDrawerOpen = false
        if !markerInputOpen {
            panel.allowsKeyFocus = false
            bubblePanel.allowsKeyFocus = false
        }
        refreshLayout()
        if restoreFocus, NSApp.isActive, let prev = previousApp, !prev.isTerminated {
            prev.activate(options: [])
        }
    }

    func stopActivePetAction() {
        if centerStageChoreographer.isActive {
            dismissCenterStageBreak(snoozeMinutes: nil)
            return
        }
        petStateController.clearOneShot()
        let now = ProcessInfo.processInfo.systemUptime
        let frame = petStateController.renderFrame(now: now, supportsLookDirections: petSpriteView.supportsLookDirections)
        petSpriteView.update(frame: frame)
        syncStatusBubble(from: frame)
    }

    func setDockedEdge(_ edge: PetDockedEdge, nudgeInwardOnUndock: Bool = true) {
        if centerStageChoreographer.isActive {
            cancelCenterStageImmediately(restoreHomePosition: false)
        }
        let target: PetDockedEdge
        if edge != .none && petPref.enabled && activePet?.dockAction(for: edge) != nil {
            target = edge
        } else {
            target = .none
        }

        let previous = dockedEdge
        dockedEdge = target
        petStateController.dockedEdge = target
        UserDefaults.standard.set(target.rawValue, forKey: Self.dockedEdgeDefaultsKey)

        if target != .none {
            roamTargetCenterX = nil
            petStateController.roamDirection = 0
            petStateController.clearOneShot()
            isPointerHoveringCompanion = false
            hoverExitWork?.cancel()
            hoverExitWork = nil
            collapsed = true
            UserDefaults.standard.set(true, forKey: Self.collapsedDefaultsKey)
            if markerInputOpen {
                closeMarkerInput(restoreFocus: false)
            }
            if restTimerDrawerOpen {
                closeRestTimerDrawer(restoreFocus: false)
            }
            if previous != target {
                NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
            }
        } else if previous != .none {
            if nudgeInwardOnUndock, let screen = bestScreen(for: panel.frame) {
                let vis = screen.visibleFrame
                var origin = panel.frame.origin
                if previous == .right {
                    origin.x = max(vis.minX + 16, vis.maxX - panel.frame.width - 52)
                } else if previous == .left {
                    origin.x = min(vis.maxX - panel.frame.width - 16, vis.minX + 52)
                }
                panel.setFrameOrigin(origin)
            }
            // Always sync savedAnchorPoint to the pet's current (post-drag or nudged) screen position
            // before refreshLayout(forceResize: true) so resizeToFit never snaps her back to the old edge.
            savedAnchorPoint = currentPetAnchorOnScreen()
        }

        let now = ProcessInfo.processInfo.systemUptime
        let frame = petStateController.renderFrame(now: now, supportsLookDirections: petSpriteView.supportsLookDirections)
        petSpriteView.update(frame: frame)
        syncStatusBubble(from: frame)
        refreshLayout(forceResize: true)
        saveAnchorAndOrigin()
    }

    func updateAgentActivity(_ activity: PetAgentActivity) {
        let now = ProcessInfo.processInfo.systemUptime
        activeAgentSessionKey = activity.sessionKey
        petStateController.updateAgentActivity(activity, now: now)
        let frame = petStateController.renderFrame(now: now, supportsLookDirections: petSpriteView.supportsLookDirections)
        petSpriteView.update(frame: frame)
        syncStatusBubble(from: frame)
    }

    private func startAnimationLoop() {
        let wantHighFPS = centerStageChoreographer.needsHighFrameRate
        if animationTimer != nil && isHighFrameRateLoop == wantHighFPS {
            return
        }
        animationTimer?.invalidate()
        animationTimer = nil
        isHighFrameRateLoop = wantHighFPS
        lastTickUptime = ProcessInfo.processInfo.systemUptime
        lastMouseScreenPoint = NSEvent.mouseLocation
        let interval: TimeInterval = wantHighFPS ? (1.0 / 60.0) : (1.0 / 20.0)
        let timer = Timer(timeInterval: interval, repeats: true) { [weak self] _ in
            self?.tickPetAnimation()
        }
        RunLoop.main.add(timer, forMode: .common)
        animationTimer = timer
    }

    private func syncAnimationLoopRate() {
        guard panel.isVisible && petPref.enabled else { return }
        startAnimationLoop()
    }

    private func stopAnimationLoop() {
        animationTimer?.invalidate()
        animationTimer = nil
        isHighFrameRateLoop = false
    }

    private func tickPetAnimation() {
        guard panel.isVisible, petPref.enabled else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let rawDt = max(0, now - lastTickUptime)
        let dt = min(0.2, rawDt)
        lastTickUptime = now

        let mouse = NSEvent.mouseLocation
        if hypot(mouse.x - lastMouseScreenPoint.x, mouse.y - lastMouseScreenPoint.y) > 1.5 {
            lastMouseScreenPoint = mouse
            lastMouseMoveUptime = now
        }

        // 0. Advance aggressive center-stage rest choreography & break countdown if active
        stepCenterStage(dt: rawDt, now: now)

        // 1. Track hover state cleanly for collapsed pet hover micro-bar (never gets stuck)
        updateHoverState(mouseLocation: mouse)

        // 2. Update Codex V2 16-direction cursor gaze when idle & pointer active (paused when edge-docked or center-stage)
        if petPref.followCursor && dockedEdge == .none && !centerStageChoreographer.isActive && petSpriteView.supportsLookDirections && !isTrackingInteraction && (now - lastMouseMoveUptime) < 3.6 {
            let headInWindow = petSpriteView.convert(petSpriteView.headCenterInView, to: nil)
            let headOnScreen = panel.convertPoint(toScreen: headInWindow)
            petStateController.lookDirectionIndex = PetLookCalculator.directionIndex(
                fromHeadCenter: headOnScreen,
                toCursor: mouse,
                deadzoneRadius: max(30, petPref.size.pointSize.width * 0.36),
                previousIndex: petStateController.lookDirectionIndex
            )
        } else {
            petStateController.lookDirectionIndex = nil
        }

        // 3. Optional gentle autonomous roam when explicitly enabled
        stepAutonomousRoam(dt: dt, now: now)

        // 3.5. Optional spontaneous idle performances (唱跳 / 弹吉他 / 写歌 / 给粉丝写信)
        stepIdlePerformances(now: now)

        // 3.6. Periodic rest reminder timer (reminds user to hydrate & stretch at configured interval)
        stepRestReminder(now: now)

        // 4. Advance sprite frame state machine
        petStateController.recordingState = snapshot.state
        petStateController.hasActiveMailAlert = (activeMailAlert != nil)
        petStateController.isDropTargeted = (activeDropHint != nil)
        let frame = petStateController.step(
            dt: dt,
            now: now,
            supportsLookDirections: petSpriteView.supportsLookDirections
        )
        petSpriteView.update(frame: frame)
        syncStatusBubble(from: frame)
    }

    private func updateHoverState(mouseLocation: NSPoint) {
        guard !isTrackingInteraction else { return }
        if centerStageChoreographer.isActive {
            hoverExitWork?.cancel()
            hoverExitWork = nil
            petSpriteView.isHoveredVisual = false
            if isPointerHoveringCompanion {
                isPointerHoveringCompanion = false
                refreshLayout()
            }
            return
        }

        let overPet: Bool
        if !petStageContainer.isHidden {
            let petWinRect = petSpriteView.convert(petSpriteView.interactiveHitRect.insetBy(dx: -8, dy: -8), to: nil)
            let petScreenRect = panel.convertToScreen(petWinRect)
            overPet = petScreenRect.contains(mouseLocation)
        } else {
            overPet = false
        }

        let overBubble: Bool
        if petPref.enabled && bubblePanel.isVisible && bubblePanel.alphaValue > 0.05 && !dockGlassSurface.isHidden {
            let bubbleWinRect = dockGlassSurface.convert(dockGlassSurface.bounds.insetBy(dx: -8, dy: -8), to: nil)
            let bubbleScreenRect = bubblePanel.convertToScreen(bubbleWinRect)
            overBubble = bubbleScreenRect.contains(mouseLocation)
        } else {
            overBubble = false
        }

        let bubbleHasKeyboardFocus = (markerInputOpen || restTimerDrawerOpen) && speechBubbleHostPanel.isKeyWindow

        petSpriteView.isHoveredVisual = overPet

        let shouldHover = overPet || (isPointerHoveringCompanion && overBubble) || bubbleHasKeyboardFocus || restTimerDrawerOpen
        if shouldHover {
            hoverExitWork?.cancel()
            hoverExitWork = nil
            if !isPointerHoveringCompanion {
                isPointerHoveringCompanion = true
                refreshLayout()
            }
        } else if isPointerHoveringCompanion && hoverExitWork == nil {
            let work = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.hoverExitWork = nil
                if self.isPointerHoveringCompanion {
                    self.isPointerHoveringCompanion = false
                    self.refreshLayout()
                }
            }
            hoverExitWork = work
            DispatchQueue.main.asyncAfter(
                deadline: .now() + PetBubbleLayoutCalculator.defaultHoverLingerSeconds,
                execute: work
            )
        }
    }

    private func stepAutonomousRoam(dt: TimeInterval, now: TimeInterval) {
        let canRoam = petPref.roamEnabled
            && dockedEdge == .none
            && !centerStageChoreographer.isActive
            && collapsed
            && !isTrackingInteraction
            && !isPointerHoveringCompanion
            && activeMailAlert == nil
            && activeDropHint == nil
            && !restTimerDrawerOpen
            && snapshot.state == .idle
            && !petStateController.agentActivity.isActive
            && !petStateController.hasActiveOneShot

        guard canRoam else {
            if petStateController.roamDirection != 0 {
                petStateController.roamDirection = 0
                roamTargetCenterX = nil
            }
            return
        }

        if let targetX = roamTargetCenterX {
            let currentCenterX = currentPetAnchorOnScreen().x
            let delta = targetX - currentCenterX
            if abs(delta) < 3.0 {
                roamTargetCenterX = nil
                petStateController.roamDirection = 0
                roamNextChangeUptime = now + Double.random(in: 11.0...22.0)
                saveAnchorAndOrigin()
                return
            }
            let speed: CGFloat = 62.0
            let stepX = (delta > 0 ? 1.0 : -1.0) * min(abs(delta), speed * CGFloat(dt))
            petStateController.roamDirection = delta > 0 ? 1 : -1
            var origin = panel.frame.origin
            origin.x += stepX
            panel.setFrameOrigin(origin)
            ensureOnScreen()
            savedAnchorPoint = currentPetAnchorOnScreen()
            if bubblePanel.isVisible {
                positionAndShowBubblePanel(animated: false)
            }
        } else if now >= roamNextChangeUptime {
            if roamNextChangeUptime == 0 {
                roamNextChangeUptime = now + Double.random(in: 8.0...15.0)
                return
            }
            guard let screen = bestScreen(for: panel.frame) else { return }
            let vis = screen.visibleFrame
            let curX = currentPetAnchorOnScreen().x
            let margin: CGFloat = max(80, panel.frame.width * 0.5 + 24)
            let minX = vis.minX + margin
            let maxX = vis.maxX - margin
            guard maxX > minX + 40 else { return }
            let stride = CGFloat.random(in: 80...200) * (Bool.random() ? 1 : -1)
            let nextTarget = min(maxX, max(minX, curX + stride))
            if abs(nextTarget - curX) > 36 {
                roamTargetCenterX = nextTarget
            } else {
                roamNextChangeUptime = now + Double.random(in: 8.0...14.0)
            }
        }
    }

    private func stepIdlePerformances(now: TimeInterval) {
        let eligible = activePet?.idleEligibleExtraActions ?? []
        let canPerform = petPref.enabled
            && petPref.idleActionsEnabled
            && !eligible.isEmpty
            && dockedEdge == .none
            && !centerStageChoreographer.isActive
            && collapsed
            && !isTrackingInteraction
            && !isPointerHoveringCompanion
            && activeMailAlert == nil
            && activeDropHint == nil
            && !restTimerDrawerOpen
            && snapshot.state == .idle
            && !petStateController.agentActivity.isActive
            && petStateController.roamDirection == 0
            && !petStateController.hasActiveOneShot

        guard canPerform else { return }

        if nextIdleActionUptime == 0 {
            nextIdleActionUptime = now + Double.random(in: 38.0...65.0)
            return
        }
        guard now >= nextIdleActionUptime else { return }

        let pool = eligible.count > 1
            ? eligible.filter { $0.id != lastIdleActionId }
            : eligible
        if let picked = pool.randomElement() {
            lastIdleActionId = picked.id
            let idleCycles = max(2, picked.defaultCycles / 2)
            petStateController.triggerExtraAction(picked, cycles: idleCycles, now: now)
        }
        nextIdleActionUptime = now + Double.random(in: 55.0...95.0)
    }

    private func stepRestReminder(now: TimeInterval) {
        guard petPref.enabled, petPref.restReminderEnabled else { return }
        if centerStageChoreographer.isActive {
            return
        }
        if now - lastRestIdleProbeUptime >= 1.0 {
            lastRestIdleProbeUptime = now
            if let anyInput = CGEventType(rawValue: ~0) {
                let idle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyInput)
                if idle.isFinite && idle >= 0 {
                    cachedUserIdleSeconds = idle
                }
            }
        }
        let canTriggerNow = !isTrackingInteraction
            && activeDropHint == nil
            && snapshot.state != .recording
        if restReminderScheduler.evaluate(
            now: now,
            userIdleSeconds: cachedUserIdleSeconds,
            canTriggerNow: canTriggerNow
        ) {
            triggerRestReminder(isScheduled: true)
        }
        updateRestTimerControlsAppearance(force: false)
    }

    private func updateRestTimerControlsAppearance(force: Bool) {
        let now = ProcessInfo.processInfo.systemUptime
        let enabled = petPref.restReminderEnabled
        let remSec: Int
        if enabled, let rem = restReminderScheduler.remainingSeconds(now: now) {
            remSec = Int(ceil(rem))
        } else {
            remSec = -1
        }
        if !force && remSec == lastRenderedRestCountdownSecond {
            return
        }
        lastRenderedRestCountdownSecond = remSec

        let accent: NSColor = (petPref.restReminderStyle == .tsundere) ? .silingTsundereRose : .silingRestTeal
        let countdownStr = (remSec >= 0) ? PetRestReminderScheduler.formatCountdown(seconds: TimeInterval(remSec)) : ""

        let tipMode = petPref.restReminderMode == .aggressive
            ? "居中督促（休息 \(petPref.restBreakDurationMinutes) 分钟）"
            : "轻量气泡"
        if enabled && !countdownStr.isEmpty {
            let tip = "休息倒计时剩余 \(countdownStr)（每 \(petPref.restReminderIntervalMinutes) 分钟 · \(petPref.restReminderStyle.label) · \(tipMode)）· 点击打开倒计时设置"
            petQuickRestBtn.configure(
                title: countdownStr,
                symbol: "timer",
                symbolSize: 10.5,
                tooltip: tip,
                style: .softAccent(accent),
                height: 24,
                horizontalPadding: 6
            )
            restTimerBtn.configure(
                title: countdownStr,
                symbol: "timer",
                symbolSize: 11,
                tooltip: tip,
                style: .softAccent(accent),
                height: 26,
                horizontalPadding: 7
            )
            restTimerStatusBadge.stringValue = " ⏱ \(countdownStr) "
            restTimerStatusBadge.textColor = accent
            restTimerStatusBadge.layer?.backgroundColor = accent.withAlphaComponent(0.14).cgColor
            restTimerToggleBtn.title = "暂停"
            restTimerSnoozeBtn.isHidden = false
        } else {
            let tip = "定时休息提醒已关闭 · 点击在悬浮窗设置倒计时"
            petQuickRestBtn.configure(
                title: "",
                symbol: "timer",
                symbolSize: 11,
                tooltip: tip,
                style: .ghost,
                height: 24,
                horizontalPadding: 5
            )
            restTimerBtn.configure(
                title: "休息",
                symbol: "timer",
                symbolSize: 11,
                tooltip: tip,
                style: .ghost,
                height: 26,
                horizontalPadding: 7
            )
            restTimerStatusBadge.stringValue = " ⏱ 已暂停 "
            restTimerStatusBadge.textColor = .secondaryLabelColor
            restTimerStatusBadge.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.08).cgColor
            restTimerToggleBtn.title = "开启"
            restTimerSnoozeBtn.isHidden = true
        }
        petQuickRestBtn.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold)
        restTimerBtn.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold)

        for (mins, btn) in restTimerPresetBtns {
            let active = enabled && petPref.restReminderIntervalMinutes == mins
            btn.configure(
                title: "\(mins)分",
                tooltip: "立即开始 \(mins) 分钟休息倒计时",
                style: active ? .softAccent(accent) : .ghost,
                height: 22,
                horizontalPadding: 6
            )
            btn.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: active ? .semibold : .medium)
        }

        for (style, btn) in restTimerStyleBtns {
            let active = (petPref.restReminderStyle == style)
            let styleTint: NSColor
            switch style {
            case .tsundere: styleTint = .silingTsundereRose
            case .gentle: styleTint = .silingRestTeal
            case .random: styleTint = .systemPurple
            }
            let tip: String
            switch style {
            case .tsundere: tip = "傲娇督促：乐正绫鼓着脸指着你提醒休息"
            case .gentle: tip = "温柔端茶：乐正绫端着热茶温柔提醒休息"
            case .random: tip = "随机轮换：傲娇与温柔两种风格交替登场"
            }
            btn.configure(
                title: style.label,
                tooltip: tip,
                style: active ? .softAccent(styleTint) : .ghost,
                height: 21,
                horizontalPadding: 7
            )
            btn.font = NSFont.systemFont(ofSize: 10.5, weight: active ? .semibold : .medium)
        }

        for (mode, btn) in restTimerModeBtns {
            let active = (petPref.restReminderMode == mode)
            let modeTint: NSColor = (mode == .aggressive) ? .silingCrimson : .silingRestTeal
            let tip = (mode == .aggressive)
                ? "居中督促：桌宠经动画过渡来到桌面中央执行提醒动作，并展开休息倒计时弹窗"
                : "轻量气泡：桌宠在原位播放动画并弹出提示气泡"
            btn.configure(
                title: mode.label,
                tooltip: tip,
                style: active ? .softAccent(modeTint) : .ghost,
                height: 21,
                horizontalPadding: 7
            )
            btn.font = NSFont.systemFont(ofSize: 10.5, weight: active ? .semibold : .medium)
        }

        let isAggressive = (petPref.restReminderMode == .aggressive)
        restTimerBreakLabel.isHidden = !isAggressive
        for (mins, btn) in restTimerBreakBtns {
            btn.isHidden = !isAggressive
            let active = isAggressive && (petPref.restBreakDurationMinutes == mins)
            btn.configure(
                title: "\(mins)分",
                tooltip: "设置居中休息弹窗默认倒计时为 \(mins) 分钟",
                style: active ? .softAccent(.silingCrimson) : .ghost,
                height: 21,
                horizontalPadding: 6
            )
            btn.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: active ? .semibold : .medium)
        }

        restTimerPreviewBtn.toolTip = isAggressive
            ? "立即试看居中督促过场动画与休息倒计时弹窗"
            : "立即播放当前风格的提醒休息动画"

        restTimerStartBtn.configure(
            title: "开始",
            tooltip: "按输入框分钟数启动或重置休息倒计时",
            style: .softAccent(accent),
            height: 22,
            horizontalPadding: 7
        )
        restTimerToggleBtn.invalidateIntrinsicContentSize()
    }

    private func syncStatusBubble(from frame: PetRenderFrame) {
        let shouldShow = petPref.enabled && !frame.statusText.isEmpty && activeDropHint == nil
        let nextText = shouldShow ? frame.statusText : ""
        let nextTone = frame.statusTone
        if nextText == activeStatusBubbleText && nextTone == activeStatusBubbleTone && statusBubbleRow.isHidden == !shouldShow {
            return
        }
        activeStatusBubbleText = nextText
        activeStatusBubbleTone = nextTone

        if shouldShow {
            let dotColor: NSColor
            switch nextTone {
            case .waiting: dotColor = .systemOrange
            case .running: dotColor = .systemPurple
            case .review: dotColor = .systemGreen
            case .failed: dotColor = .systemRed
            case .recording: dotColor = .systemRed
            case .rest: dotColor = .silingRestTeal
            case .restTsundere: dotColor = .silingTsundereRose
            case .neutral: dotColor = .silingCrimson
            }
            statusBubbleDot.layer?.backgroundColor = dotColor.cgColor
            statusBubbleBtn.title = nextText
            switch nextTone {
            case .rest, .restTsundere:
                statusBubbleBtn.toolTip = "点击确认已收到休息提醒并重新开始计时"
            case .neutral:
                statusBubbleBtn.toolTip = "点击关闭当前动作提示"
            default:
                statusBubbleBtn.toolTip = "点击在 Agent 工作台查看详情"
            }
            statusBubbleBtn.invalidateIntrinsicContentSize()
            statusBubbleRow.isHidden = false
        } else {
            statusBubbleRow.isHidden = true
        }
        refreshLayout()
    }

    // MARK: - Public Lifecycle & Updates

    func show() {
        ensureOnScreen()
        savedAnchorPoint = currentPetAnchorOnScreen()
        panel.orderFrontRegardless()
        if petPref.enabled {
            startAnimationLoop()
            if dockedEdge == .none {
                triggerPetReaction(.waving)
            }
            refreshLayout()
        }
    }

    func hide() {
        cancelCenterStageImmediately(restoreHomePosition: true)
        stopAnimationLoop()
        hoverExitWork?.cancel()
        hoverExitWork = nil
        isPointerHoveringCompanion = false
        dismissMailAlert()
        closeMarkerInput(restoreFocus: false)
        closeRestTimerDrawer(restoreFocus: false)
        saveAnchorAndOrigin()
        hideBubblePanel(animated: false)
        panel.orderOut(nil)
    }

    func update(snapshot next: RecordingSnapshot) {
        let prevState = snapshot.state
        self.snapshot = next
        petStateController.recordingState = next.state
        if next.state == .idle && markerInputOpen {
            closeMarkerInput(restoreFocus: false)
        }
        if prevState != .idle && next.state == .idle {
            triggerPetReaction(.jumping)
        }
        refreshLayout()
    }

    func updateClipCount(_ count: Int) {
        let increased = count > clipCount
        clipCount = max(0, count)
        if increased {
            triggerPetReaction(.jumping)
        }
    }

    private static func truncate(_ text: String, maxChars: Int) -> String {
        let clean = text
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard clean.count > maxChars, maxChars > 1 else { return clean }
        return String(clean.prefix(maxChars - 1)) + "…"
    }

    func updateMailBadge(
        unreadCount: Int,
        latestMail nextLatest: MailBadgeMessage? = nil
    ) {
        mailUnreadCount = max(0, unreadCount)
        if mailUnreadCount == 0 {
            latestMail = nil
            if activeMailAlert != nil && activeMailAlert?.isDemo != true {
                dismissMailAlert()
                return
            }
        } else if let nextLatest {
            latestMail = nextLatest
        }
        refreshLayout()
    }

    func setMailMarkReadBusy(_ busy: Bool) {
        isMarkingMailRead = busy
        mailAlertMarkReadBtn.isEnabled = !busy
        mailAlertMarkReadBtn.title = busy ? "…" : "已读"
        mailAlertMarkReadBtn.invalidateIntrinsicContentSize()
    }

    private func scheduleMailAlertDismiss(after delay: TimeInterval) {
        mailAlertDismissWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.activeMailAlert != nil else { return }
            if self.isMarkingMailRead
                || self.panel.frame.contains(NSEvent.mouseLocation)
                || (self.bubblePanel.isVisible && self.bubblePanel.frame.contains(NSEvent.mouseLocation)) {
                self.scheduleMailAlertDismiss(after: 4.0)
                return
            }
            self.dismissMailAlert()
        }
        mailAlertDismissWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    func showNewMailAlert(_ notice: MailNotice, duration: TimeInterval = 12.0) {
        mailAlertDismissWork?.cancel()
        mailAlertDismissWork = nil

        if !notice.isDemo {
            mailUnreadCount = max(notice.unreadCount, notice.isManualPreview ? notice.unreadCount : mailUnreadCount)
            if !notice.threadId.isEmpty || !notice.messageId.isEmpty {
                latestMail = MailBadgeMessage(
                    messageId: notice.messageId,
                    threadId: notice.threadId,
                    accountName: notice.accountName,
                    subject: notice.subject,
                    fromName: notice.sender,
                    snippet: notice.snippet
                )
            }
        }
        activeMailAlert = notice
        setMailMarkReadBusy(false)

        let acc = Self.truncate(notice.accountName, maxChars: 10)
        if notice.isManualPreview {
            mailAlertBadgeLabel.stringValue = acc.isEmpty ? " ✉ 未读(\(max(1, mailUnreadCount))) " : " ✉ \(acc) "
        } else {
            mailAlertBadgeLabel.stringValue = acc.isEmpty ? " ✉ 新邮件 " : " ✉ \(acc) "
        }

        let sender = notice.sender.isEmpty ? "新发件人" : Self.truncate(notice.sender, maxChars: 14)
        let subject = notice.subject.isEmpty ? "(无主题)" : Self.truncate(notice.subject, maxChars: 22)
        let moreSuffix: String
        if notice.isManualPreview && mailUnreadCount > 1 {
            moreSuffix = " · 共\(mailUnreadCount)封未读"
        } else if notice.newCount > 1 {
            moreSuffix = " 等\(notice.newCount)封"
        } else {
            moreSuffix = ""
        }
        mailAlertContentBtn.title = "\(sender)：\(subject)\(moreSuffix)"
        mailAlertContentBtn.invalidateIntrinsicContentSize()

        let cleanSnippet = Self.truncate(notice.snippet, maxChars: 90)
        if cleanSnippet.isEmpty {
            mailAlertSnippetBtn.isHidden = true
            mailAlertSnippetBtn.title = ""
            mailAlertSnippetBtn.toolTip = nil
        } else {
            mailAlertSnippetBtn.title = cleanSnippet
            mailAlertSnippetBtn.invalidateIntrinsicContentSize()
            mailAlertSnippetBtn.isHidden = false
        }

        var tipLines = [notice.isManualPreview ? "未读邮件预览（共 \(mailUnreadCount) 封未读）" : "新邮件提醒（共 \(mailUnreadCount) 封未读）"]
        if !notice.accountName.isEmpty { tipLines.append("邮箱：\(notice.accountName)") }
        tipLines.append("发件人：\(notice.sender.isEmpty ? "未知" : notice.sender)")
        tipLines.append("主题：\(notice.subject.isEmpty ? "(无主题)" : notice.subject)")
        if !notice.snippet.isEmpty { tipLines.append("简介：\(Self.truncate(notice.snippet, maxChars: 160))") }
        tipLines.append("点击在邮件工作台查看，或点右侧「已读」直接标为已读")
        let fullTip = tipLines.joined(separator: "\n")
        mailAlertContentBtn.toolTip = fullTip
        if !cleanSnippet.isEmpty {
            mailAlertSnippetBtn.toolTip = fullTip
        }

        dockGlassSurface.isAlerting = true
        if !notice.isManualPreview {
            triggerPetReaction(.waving)
        }
        refreshLayout()
        if panel.isVisible {
            panel.orderFrontRegardless()
        }

        scheduleMailAlertDismiss(after: duration)
    }

    func dismissMailAlert() {
        mailAlertDismissWork?.cancel()
        mailAlertDismissWork = nil
        let wasAlerting = activeMailAlert != nil || dockGlassSurface.isAlerting
        activeMailAlert = nil
        isMarkingMailRead = false
        mailAlertMarkReadBtn.isEnabled = true
        mailAlertMarkReadBtn.title = "已读"
        dockGlassSurface.isAlerting = false
        if wasAlerting {
            refreshLayout()
        }
    }

    // MARK: - Layout & Visual Refresh

    private func updateMailButtonsAppearance() {
        let isAlerting = activeMailAlert != nil
        let hasUnread = mailUnreadCount > 0
        let badgeText = mailUnreadCount > 99 ? "99+" : "\(mailUnreadCount)"
        let accentTint: NSColor = isAlerting ? .systemOrange : .silingCrimson

        var tip = hasUnread
            ? "有 \(mailUnreadCount) 封未读邮件 · 点击展开预览/设为已读（再次点击或右键打开工作台）"
            : "打开工作台「邮件」（暂无未读）"
        if hasUnread, let latest = latestMail {
            let sender = latest.displaySender
            if !sender.isEmpty || !latest.subject.isEmpty {
                tip += "\n最新：\(sender.isEmpty ? "" : "\(sender) — ")\(latest.subject)"
            }
            let snippet = Self.truncate(latest.snippet, maxChars: 80)
            if !snippet.isEmpty {
                tip += "\n简介：\(snippet)"
            }
        }

        if hasUnread || isAlerting {
            mailBtn.configure(
                title: hasUnread ? badgeText : "新",
                symbol: "envelope.badge.fill",
                symbolSize: 11,
                tooltip: tip,
                style: .softAccent(accentTint),
                height: 26,
                horizontalPadding: 7
            )
            petQuickMailBtn.configure(
                title: hasUnread ? badgeText : "新",
                symbol: "envelope.badge.fill",
                symbolSize: 10.5,
                tooltip: tip,
                style: .softAccent(accentTint),
                height: 24,
                horizontalPadding: 6
            )
            collapsedMailBtn.configure(
                title: hasUnread ? badgeText : "新",
                symbol: "envelope.badge.fill",
                symbolSize: 10.5,
                tooltip: tip,
                style: .pillBadge(accentTint),
                height: 22,
                horizontalPadding: 7
            )
            petFloatingMailBadge.configure(
                title: badgeText,
                symbol: "envelope.fill",
                symbolSize: 9,
                tooltip: tip,
                style: .pillBadge(accentTint),
                height: 19,
                horizontalPadding: 6
            )
        } else {
            mailBtn.configure(
                title: "",
                symbol: "envelope",
                symbolSize: 11.5,
                tooltip: tip,
                style: .ghost,
                height: 26,
                horizontalPadding: 6
            )
            petQuickMailBtn.configure(
                title: "",
                symbol: "envelope",
                symbolSize: 11,
                tooltip: tip,
                style: .ghost,
                height: 24,
                horizontalPadding: 5
            )
        }
    }

    private func formatTimer(_ ms: Int) -> String {
        let total = max(0, ms / 1000)
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        return h > 0 ? String(format: "%02d:%02d:%02d", h, m, s) : String(format: "%02d:%02d", m, s)
    }

    private func refreshLayout(forceResize: Bool = false) {
        let isRecording = snapshot.state == .recording || snapshot.state == .paused
        let isPaused = snapshot.state == .paused
        let petMode = petPref.enabled

        syncSurfaceHost(petMode: petMode)

        petStageContainer.isHidden = !petMode

        let showStatusRow = petMode && !activeStatusBubbleText.isEmpty && activeDropHint == nil
        statusBubbleRow.isHidden = !showStatusRow

        // Determine what dialogue bubble / glass dock content should be shown
        let showPetHoverMicroBar = petMode && collapsed && !isRecording && (isPointerHoveringCompanion || restTimerDrawerOpen)
        let showPetCollapsedRecordingPill = petMode && collapsed && isRecording
        let hasInlineDrawer = (activeDropHint != nil) || (activeMailAlert != nil) || (!collapsed && isRecording && markerInputOpen) || restTimerDrawerOpen
        let showMainRow = !collapsed || !petMode || showPetHoverMicroBar || showPetCollapsedRecordingPill
        mainStack.isHidden = !showMainRow

        let hasContentBelowStatus = showMainRow || hasInlineDrawer
        statusBubbleDivider.isHidden = !(showStatusRow && hasContentBelowStatus)

        let showGlassDock = !petMode || !collapsed || showPetHoverMicroBar || showPetCollapsedRecordingPill || hasInlineDrawer || showStatusRow
        dockGlassSurface.isHidden = !showGlassDock

        // Floating shoulder badge on pet only when collapsed & dialogue bubble isn't already showing mail controls
        petFloatingMailBadge.isHidden = !(petMode && collapsed && mailUnreadCount > 0 && !showPetHoverMicroBar && activeMailAlert == nil)

        let showClassicCollapsed = !petMode && collapsed
        let showExpanded = !collapsed

        // Collapse chevron icon
        let collapseSymbol = petMode
            ? "chevron.down"
            : (collapsed ? "chevron.right" : "chevron.left")
        collapseBtn.configure(
            title: "",
            symbol: collapseSymbol,
            symbolSize: 10.5,
            tooltip: collapsed ? "展开悬浮工具栏" : (petMode ? "收起对话框（悬停角色时再显示）" : "收起为迷你胶囊"),
            style: .ghost,
            height: 26,
            horizontalPadding: 6
        )

        recDotView.isHidden = !(isRecording && (showClassicCollapsed || showPetCollapsedRecordingPill || showExpanded))
        recDotView.layer?.backgroundColor = (isPaused ? NSColor.systemOrange : NSColor.systemRed).cgColor

        // Classic collapsed cluster
        classicBrandBadge.isHidden = !showClassicCollapsed
        if showClassicCollapsed {
            classicBrandBadge.stringValue = isRecording ? formatTimer(snapshot.elapsedMs) : "Library"
        }
        collapsedLauncherBtn.isHidden = !showClassicCollapsed
        collapsedQuickChatBtn.isHidden = !showClassicCollapsed
        collapsedQuickNoteBtn.isHidden = !showClassicCollapsed
        collapsedMailBtn.isHidden = !(showClassicCollapsed && (mailUnreadCount > 0 || activeMailAlert != nil))

        // Pet hover dialogue quick-controls (auto-positioned around her without ever pushing her off edges)
        petQuickLauncherBtn.isHidden = !showPetHoverMicroBar
        petQuickChatBtn.isHidden = !showPetHoverMicroBar
        petQuickNoteBtn.isHidden = !showPetHoverMicroBar
        petQuickRecBtn.isHidden = !showPetHoverMicroBar
        petQuickMailBtn.isHidden = !showPetHoverMicroBar
        petQuickRestBtn.isHidden = !showPetHoverMicroBar
        petQuickExpandBtn.isHidden = !showPetHoverMicroBar

        // Expanded primary controls
        launcherBtn.isHidden = !showExpanded
        quickChatBtn.isHidden = !showExpanded
        quickNoteBtn.isHidden = !showExpanded
        dividerA.isHidden = !showExpanded

        // Recording controls (idle vs active)
        startRecBtn.isHidden = !(showExpanded && !isRecording)
        modeBtn.isHidden = !(showExpanded && !isRecording)
        modeBtn.title = selectedMode.label
        modeBtn.invalidateIntrinsicContentSize()

        let showActiveRecordingStrip = isRecording && (showExpanded || showPetCollapsedRecordingPill)
        stopRecBtn.isHidden = !showActiveRecordingStrip
        pauseRecBtn.isHidden = !showActiveRecordingStrip
        timerLabel.isHidden = !showActiveRecordingStrip
        micMeter.isHidden = !(showExpanded && isRecording && snapshot.mode != .system)
        sysMeter.isHidden = !(showExpanded && isRecording && snapshot.mode != .mic)
        markerBtn.isHidden = !(showExpanded && isRecording)
        openMeetingBtn.isHidden = !showExpanded

        if isRecording {
            timerLabel.stringValue = formatTimer(snapshot.elapsedMs)
            micMeter.update(level: snapshot.micLevel)
            sysMeter.update(level: snapshot.systemLevel)
            pauseRecBtn.configure(
                title: "",
                symbol: isPaused ? "play.fill" : "pause.fill",
                symbolSize: 10.5,
                tooltip: isPaused ? "继续录音" : "暂停录音",
                style: .ghost,
                height: 26,
                horizontalPadding: 6
            )
        }

        restTimerBtn.isHidden = !(showExpanded && petMode)
        mailBtn.isHidden = !showExpanded
        collapseBtn.isHidden = !(showExpanded || showClassicCollapsed)

        updateMailButtonsAppearance()
        updateRestTimerControlsAppearance(force: true)

        dropHintWidthConstraint?.constant = collapsed ? 220 : 340
        mailAlertSnippetWidthConstraint?.constant = collapsed ? 370 : 475
        dropHintRow.isHidden = (activeDropHint == nil)
        mailAlertRow.isHidden = (activeMailAlert == nil)
        mailAlertDivider.isHidden = !showMainRow
        markerRow.isHidden = !(showExpanded && isRecording && markerInputOpen)
        restTimerRow.isHidden = !restTimerDrawerOpen
        restTimerDivider.isHidden = !showMainRow

        dockGlassSurface.cornerRadius = (hasInlineDrawer || showStatusRow) ? 15 : 16
        if !centerStageChoreographer.isActive && !centerStageCanvasExpanded {
            resizeToFit(force: forceResize)
        }
        syncDecoupledBubblePanel(shouldShow: petMode && showGlassDock && !centerStageChoreographer.isActive)
    }

    private func syncDecoupledBubblePanel(shouldShow: Bool) {
        guard petPref.enabled else {
            hideBubblePanel(animated: false)
            return
        }
        if !shouldShow || !panel.isVisible || isTrackingInteraction || centerStageChoreographer.isActive {
            let allowFade = panel.isVisible && !isTrackingInteraction && !centerStageChoreographer.isActive
            hideBubblePanel(animated: allowFade)
            return
        }
        positionAndShowBubblePanel(animated: true)
    }

    private func positionAndShowBubblePanel(animated: Bool) {
        guard petPref.enabled, panel.isVisible, !dockGlassSurface.isHidden else { return }
        guard let screen = bestScreen(for: panel.frame) else { return }

        dockRootStack.layoutSubtreeIfNeeded()
        let rawBodySize = dockRootStack.fittingSize
        let bodySize = CGSize(
            width: max(68, ceil(rawBodySize.width)),
            height: max(28, ceil(rawBodySize.height))
        )

        containerView.layoutSubtreeIfNeeded()
        let petRectInWin = petSpriteView.convert(petSpriteView.bounds, to: nil)
        let petRectOnScreen = panel.convertToScreen(petRectInWin)

        let layout = PetBubbleLayoutCalculator.computeLayout(
            petRect: petRectOnScreen,
            bubbleBodySize: bodySize,
            visibleFrame: screen.visibleFrame,
            dockedEdge: dockedEdge,
            tailHeight: dockGlassSurface.tailHeight,
            tailWidth: dockGlassSurface.tailWidth,
            cornerRadius: dockGlassSurface.cornerRadius
        )

        dockGlassSurface.setSpeechTail(edge: layout.tailEdge, offset: layout.tailOffsetFromLeading)

        let panelFrame = layout.frame.insetBy(dx: -bubbleShadowPad, dy: -bubbleShadowPad)
        if !bubblePanel.frame.equalTo(panelFrame) {
            bubblePanel.setFrame(panelFrame, display: true, animate: false)
        }
        bubbleContainerView.layoutSubtreeIfNeeded()
        dockGlassSurface.layoutSubtreeIfNeeded()

        bubbleVisibilityToken += 1
        let wasVisible = bubblePanel.isVisible && bubblePanel.alphaValue > 0.9 && isBubbleDesiredVisible
        isBubbleDesiredVisible = true

        if !wasVisible {
            if !bubblePanel.isVisible {
                bubblePanel.alphaValue = animated ? 0.0 : 1.0
            }
            bubblePanel.order(.above, relativeTo: panel.windowNumber)
            if animated {
                NSAnimationContext.runAnimationGroup { ctx in
                    ctx.duration = 0.14
                    ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                    bubblePanel.animator().alphaValue = 1.0
                }
            } else {
                bubblePanel.alphaValue = 1.0
            }
        } else {
            bubblePanel.order(.above, relativeTo: panel.windowNumber)
        }
    }

    private func hideBubblePanel(animated: Bool) {
        bubbleVisibilityToken += 1
        let token = bubbleVisibilityToken
        isBubbleDesiredVisible = false
        guard bubblePanel.isVisible else {
            bubblePanel.alphaValue = 0.0
            return
        }
        if !animated {
            bubblePanel.alphaValue = 0.0
            bubblePanel.orderOut(nil)
            return
        }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.18
            ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
            bubblePanel.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            DispatchQueue.main.async {
                guard let self, self.bubbleVisibilityToken == token, !self.isBubbleDesiredVisible else { return }
                self.bubblePanel.orderOut(nil)
            }
        })
    }

    private func currentPetAnchorOnScreen() -> NSPoint {
        if petPref.enabled && !petStageContainer.isHidden {
            containerView.layoutSubtreeIfNeeded()
            let feetInWin = petStageContainer.convert(NSPoint(x: petStageContainer.bounds.midX, y: petStageContainer.bounds.minY), to: nil)
            return panel.convertPoint(toScreen: feetInWin)
        }
        return NSPoint(x: panel.frame.minX, y: panel.frame.maxY)
    }

    private func resizeToFit(force: Bool = false) {
        if isTrackingInteraction {
            pendingResizeAfterTracking = true
            return
        }

        let anchor = savedAnchorPoint ?? currentPetAnchorOnScreen()

        containerView.layoutSubtreeIfNeeded()
        let fitting = containerView.fittingSize
        let newWidth = max(96, ceil(fitting.width))
        let newHeight = max(46, ceil(fitting.height))

        // Resize first in a temporary frame to measure exact post-layout pet offset
        let current = panel.frame
        if !force && abs(newWidth - current.width) <= 1 && abs(newHeight - current.height) <= 1 {
            return
        }

        var nextOrigin = current.origin
        if petPref.enabled && !petStageContainer.isHidden {
            // Compute where the pet's feet sit inside the resized container so her position stays 100% locked
            let tempFrame = NSRect(origin: current.origin, size: NSSize(width: newWidth, height: newHeight))
            panel.setFrame(tempFrame, display: false, animate: false)
            containerView.layoutSubtreeIfNeeded()
            let feetInWin = petStageContainer.convert(NSPoint(x: petStageContainer.bounds.midX, y: petStageContainer.bounds.minY), to: nil)
            nextOrigin = NSPoint(x: anchor.x - feetInWin.x, y: anchor.y - feetInWin.y)
        } else {
            // Keep top-left anchored in classic mode
            nextOrigin = NSPoint(x: current.origin.x, y: current.maxY - newHeight)
        }

        let targetFrame = NSRect(origin: nextOrigin, size: NSSize(width: newWidth, height: newHeight))
        panel.setFrame(targetFrame, display: true, animate: false)
        ensureOnScreen()
    }

    // MARK: - Drag-and-Drop to Clip

    private func handleDragEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        let content = DockDropParser.parse(pasteboard: sender.draggingPasteboard)
        guard !content.isEmpty else {
            clearDropHoverState()
            return []
        }
        let summary = DockDropParser.previewSummary(for: content)
        let wasTargeted = dockGlassSurface.isDropTargeted
        activeDropHint = summary.isEmpty ? "松手剪藏" : summary
        dropHintLabel.stringValue = activeDropHint ?? ""
        if case .missingFiles = content {
            dropHintIcon.contentTintColor = .systemOrange
        } else {
            dropHintIcon.contentTintColor = .systemTeal
        }
        dockGlassSurface.isDropTargeted = true
        petSpriteView.isDropTargeted = true
        petStateController.isDropTargeted = true
        refreshLayout()
        if !wasTargeted {
            NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
        }
        return .copy
    }

    private func handleDragUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        dockGlassSurface.isDropTargeted ? .copy : handleDragEntered(sender)
    }

    private func clearDropHoverState() {
        let hadHover = activeDropHint != nil || dockGlassSurface.isDropTargeted || petSpriteView.isDropTargeted
        activeDropHint = nil
        dockGlassSurface.isDropTargeted = false
        petSpriteView.isDropTargeted = false
        petStateController.isDropTargeted = false
        if hadHover {
            refreshLayout()
        }
    }

    private func handlePerformDrop(_ sender: NSDraggingInfo) -> Bool {
        let content = DockDropParser.parse(pasteboard: sender.draggingPasteboard)
        clearDropHoverState()
        guard !content.isEmpty else { return false }
        NSHapticFeedbackManager.defaultPerformer.perform(.generic, performanceTime: .now)
        triggerPetReaction(.jumping)
        callbacks.onDropContent(content)
        return true
    }

    private func openMarkerInput() {
        let front = NSWorkspace.shared.frontmostApplication
        previousApp = (front?.bundleIdentifier != Bundle.main.bundleIdentifier) ? front : nil
        collapsed = false
        markerInputOpen = true
        refreshLayout()
        let host = speechBubbleHostPanel
        host.allowsKeyFocus = true
        host.makeKeyAndOrderFront(nil)
        host.makeFirstResponder(markerField)
    }

    private func closeMarkerInput(restoreFocus: Bool) {
        markerInputOpen = false
        markerField.stringValue = ""
        panel.allowsKeyFocus = false
        bubblePanel.allowsKeyFocus = false
        refreshLayout()
        if restoreFocus, NSApp.isActive, let prev = previousApp, !prev.isTerminated {
            prev.activate(options: [])
        }
    }

    // MARK: - Actions

    @objc private func toggleCollapseAction() {
        collapsed.toggle()
        UserDefaults.standard.set(collapsed, forKey: Self.collapsedDefaultsKey)
        if !collapsed && petPref.enabled && dockedEdge == .none {
            triggerPetReaction(.waving)
        }
        if collapsed && markerInputOpen {
            closeMarkerInput(restoreFocus: true)
        } else {
            refreshLayout()
        }
    }

    @objc private func statusBubbleClickedAction() {
        if activeStatusBubbleTone.isRestReminder {
            let ackStyle: PetRestReminderStyle = (activeStatusBubbleTone == .restTsundere) ? .tsundere : .gentle
            let now = ProcessInfo.processInfo.systemUptime
            restReminderScheduler.reset(now: now)
            updateRestTimerControlsAppearance(force: true)
            petStateController.clearOneShot()
            triggerPetReaction(
                .jumping,
                cycles: 1,
                holdSeconds: 1.2,
                statusText: PetRestReminderScheduler.acknowledgeMessage(style: ackStyle),
                statusTone: .neutral,
                allowWhileDocked: true
            )
            return
        }
        if activeStatusBubbleTone == .neutral && petStateController.activeExtraActionId != nil {
            stopActivePetAction()
            return
        }
        let sk = activeAgentSessionKey
        petStateController.clearTransientAgentStatus()
        let now = ProcessInfo.processInfo.systemUptime
        let frame = petStateController.renderFrame(now: now, supportsLookDirections: petSpriteView.supportsLookDirections)
        syncStatusBubble(from: frame)
        callbacks.onOpenAgentSession(sk)
    }

    @objc private func cycleModeAction() {
        selectedMode = selectedMode.next
        refreshLayout()
    }

    @objc private func startRecAction() { callbacks.onStartRecording(selectedMode) }
    @objc private func pauseRecAction() { callbacks.onPauseToggle() }
    @objc private func stopRecAction() {
        closeMarkerInput(restoreFocus: false)
        callbacks.onStopRecording()
    }

    @objc private func toggleMarkerInputAction() {
        if markerInputOpen {
            closeMarkerInput(restoreFocus: true)
        } else {
            openMarkerInput()
        }
    }

    @objc private func submitMarkerAction() {
        let text = markerField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        closeMarkerInput(restoreFocus: true)
        if !text.isEmpty {
            triggerPetReaction(.jumping)
            callbacks.onSubmitMarker(text)
        }
    }

    @objc private func cancelMarkerAction() { closeMarkerInput(restoreFocus: true) }
    @objc private func clipSelectionAction() { callbacks.onClipSelection() }
    @objc private func clipClipboardAction() { callbacks.onClipClipboard() }
    @objc private func openMeetingTabAction() { callbacks.onOpenMeetingTab() }
    @objc private func openQuickChatAction() { callbacks.onOpenQuickChat() }
    @objc private func openQuickNoteAction() { callbacks.onOpenQuickNote() }
    @objc private func openLauncherAction() { callbacks.onOpenLauncher() }
    @objc private func openClipboardHistoryAction() { callbacks.onOpenClipboardHistory() }
    @objc private func captureScreenshotAction() { callbacks.onCaptureScreenshot() }
    @objc private func pinClipboardImageAction() { callbacks.onPinClipboardImage() }

    @objc private func mailBadgeButtonAction() {
        if mailUnreadCount > 0 && activeMailAlert == nil {
            callbacks.onRequestMailPreview()
            return
        }
        openMailAction()
    }

    @objc private func openMailAction() {
        let tid = activeMailAlert?.threadId ?? latestMail?.threadId ?? ""
        dismissMailAlert()
        callbacks.onOpenMail(tid)
    }

    @objc private func markMailAlertReadAction() {
        guard let notice = activeMailAlert, !isMarkingMailRead else { return }
        callbacks.onMarkMailRead(notice)
    }

    @objc private func dismissMailAlertAction() { dismissMailAlert() }
    @objc private func previewLatestMailMenuAction() { callbacks.onRequestMailPreview() }

    @objc private func markLatestMailReadMenuAction() {
        if let active = activeMailAlert {
            callbacks.onMarkMailRead(active)
            return
        }
        guard let latest = latestMail, mailUnreadCount > 0 else { return }
        let notice = MailNotice(
            unreadCount: mailUnreadCount,
            newCount: 1,
            accountName: latest.accountName,
            sender: latest.displaySender,
            subject: latest.subject,
            snippet: latest.snippet,
            threadId: latest.threadId,
            messageId: latest.messageId,
            isManualPreview: false,
            isDemo: false
        )
        callbacks.onMarkMailRead(notice)
    }

    @objc private func openMailWorkspaceMenuAction() { openMailAction() }

    // MARK: - Pet Context Menu

    private func presentPetContextMenu(event: NSEvent) {
        menuNeedsUpdate(petContextMenu)
        NSMenu.popUpContextMenu(petContextMenu, with: event, for: petSpriteView)
    }

    @objc private func petReactionWaveAction() { triggerPetReaction(.waving, cycles: 2, allowWhileDocked: true) }
    @objc private func petReactionJumpAction() { triggerPetReaction(.jumping, cycles: 2, allowWhileDocked: true) }
    @objc private func petReactionWorkAction() {
        triggerPetReaction(.running, cycles: 3, statusText: "认真工作中…", statusTone: .running, allowWhileDocked: true)
    }
    @objc private func petReactionReviewAction() {
        triggerPetReaction(.review, cycles: 3, statusText: "检查成果中", statusTone: .review, allowWhileDocked: true)
    }
    @objc private func petExtraActionMenuAction(_ sender: NSMenuItem) {
        guard let actionId = sender.representedObject as? String, !actionId.isEmpty else { return }
        _ = triggerExtraAction(id: actionId)
    }
    @objc private func petStopActionMenuAction() {
        stopActivePetAction()
    }
    @objc private func dockPetLeftMenuAction() { setDockedEdge(.left) }
    @objc private func dockPetRightMenuAction() { setDockedEdge(.right) }
    @objc private func undockPetMenuAction() { setDockedEdge(.none) }

    @objc private func togglePetEdgeSnapMenuAction() {
        var next = petPref
        next.edgeSnapEnabled.toggle()
        petPref = next
        if !next.edgeSnapEnabled && dockedEdge != .none {
            setDockedEdge(.none)
        }
        callbacks.onPetPreferenceChanged(next)
    }

    @objc private func togglePetIdleActionsMenuAction() {
        var next = petPref
        next.idleActionsEnabled.toggle()
        petPref = next
        if !next.idleActionsEnabled {
            nextIdleActionUptime = 0
        }
        callbacks.onPetPreferenceChanged(next)
    }

    @objc private func togglePetRestReminderMenuAction() {
        var next = petPref
        next.restReminderEnabled.toggle()
        petPref = next
        restReminderScheduler.configure(
            enabled: next.restReminderEnabled,
            intervalMinutes: next.restReminderIntervalMinutes,
            now: ProcessInfo.processInfo.systemUptime
        )
        updateRestTimerControlsAppearance(force: true)
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc private func selectPetRestIntervalMenuAction(_ sender: NSMenuItem) {
        guard let mins = sender.representedObject as? Int else { return }
        startRestCountdown(minutes: mins)
    }

    private func startRestCountdown(minutes: Int) {
        let clamped = ClipperConfig.clampRestReminderIntervalMinutes(minutes)
        var next = petPref
        next.restReminderEnabled = true
        next.restReminderIntervalMinutes = clamped
        petPref = next
        let now = ProcessInfo.processInfo.systemUptime
        restReminderScheduler.configure(enabled: true, intervalMinutes: clamped, now: now)
        restReminderScheduler.reset(now: now)
        restTimerField.stringValue = "\(clamped)"
        updateRestTimerControlsAppearance(force: true)
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc private func selectPetRestStyleMenuAction(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        applyRestReminderStyle(PetRestReminderStyle.parse(raw))
    }

    @objc private func selectRestStyleFromDrawerAction(_ sender: NSButton) {
        guard let matched = restTimerStyleBtns.first(where: { $0.button === sender }) else { return }
        applyRestReminderStyle(matched.style)
    }

    private func applyRestReminderStyle(_ style: PetRestReminderStyle) {
        var next = petPref
        next.restReminderStyle = style
        petPref = next
        updateRestTimerControlsAppearance(force: true)
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc private func selectRestModeFromDrawerAction(_ sender: NSButton) {
        guard let matched = restTimerModeBtns.first(where: { $0.button === sender }) else { return }
        applyRestReminderMode(matched.mode)
    }

    @objc private func selectPetRestModeMenuAction(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        applyRestReminderMode(PetRestReminderMode.parse(raw))
    }

    private func applyRestReminderMode(_ mode: PetRestReminderMode) {
        var next = petPref
        next.restReminderMode = mode
        petPref = next
        updateRestTimerControlsAppearance(force: true)
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc private func selectRestBreakDurationFromDrawerAction(_ sender: NSButton) {
        guard sender.tag > 0 else { return }
        applyRestBreakDuration(minutes: sender.tag)
    }

    @objc private func selectPetRestBreakDurationMenuAction(_ sender: NSMenuItem) {
        guard let mins = sender.representedObject as? Int else { return }
        applyRestBreakDuration(minutes: mins)
    }

    private func applyRestBreakDuration(minutes: Int) {
        let clamped = ClipperConfig.clampRestBreakDurationMinutes(minutes)
        var next = petPref
        next.restBreakDurationMinutes = clamped
        petPref = next
        updateRestTimerControlsAppearance(force: true)
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc private func selectPetRestAggressiveActionMenuAction(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        var next = petPref
        next.restAggressiveAction = ClipperConfig.normalizeRestAggressiveAction(raw)
        petPref = next
        callbacks.onPetPreferenceChanged(next)
    }

    @objc private func previewPetRestAggressiveMenuAction() {
        triggerRestReminder(isScheduled: false, modeOverride: .aggressive)
    }

    @objc private func dismissCenterStageBreakMenuAction() {
        dismissCenterStageBreak(snoozeMinutes: nil)
    }

    @objc private func toggleRestTimerDrawerAction() {
        if restTimerDrawerOpen {
            closeRestTimerDrawer(restoreFocus: true)
        } else {
            openRestTimerDrawer()
        }
    }

    @objc private func openRestTimerDrawerMenuAction() {
        openRestTimerDrawer()
    }

    @objc private func closeRestTimerDrawerAction() {
        closeRestTimerDrawer(restoreFocus: true)
    }

    @objc private func restTimerQuickPresetAction(_ sender: NSButton) {
        let mins = sender.tag
        guard mins > 0 else { return }
        startRestCountdown(minutes: mins)
        closeRestTimerDrawer(restoreFocus: true)
    }

    @objc private func applyRestTimerCustomInputAction() {
        let raw = restTimerField.integerValue
        let target = raw > 0 ? raw : petPref.restReminderIntervalMinutes
        startRestCountdown(minutes: target)
        closeRestTimerDrawer(restoreFocus: true)
    }

    @objc private func previewPetRestReminderMenuAction() {
        triggerRestReminder(isScheduled: false)
    }

    @objc private func previewPetRestGentleMenuAction() {
        triggerRestReminder(isScheduled: false, styleOverride: .gentle)
    }

    @objc private func previewPetRestTsundereMenuAction() {
        triggerRestReminder(isScheduled: false, styleOverride: .tsundere)
    }

    @objc private func snoozePetRestReminderMenuAction() {
        snoozeRestReminder(minutes: 5)
    }

    @objc private func resetPetRestReminderMenuAction() {
        resetRestReminderTimer()
    }

    @objc private func selectPetMenuAction(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String, !id.isEmpty else { return }
        var next = petPref
        next.enabled = true
        next.petId = id
        petPref = next
        loadSelectedPet()
        triggerPetReaction(.waving)
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc private func selectPetSizeMenuAction(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String else { return }
        var next = petPref
        next.size = PetSizePreset.parse(raw)
        petPref = next
        loadSelectedPet()
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc private func togglePetFollowCursorMenuAction() {
        var next = petPref
        next.followCursor.toggle()
        petPref = next
        if !next.followCursor {
            petStateController.lookDirectionIndex = nil
        }
        callbacks.onPetPreferenceChanged(next)
    }

    @objc private func togglePetRoamMenuAction() {
        var next = petPref
        next.roamEnabled.toggle()
        petPref = next
        if !next.roamEnabled {
            petStateController.roamDirection = 0
            roamTargetCenterX = nil
        } else {
            roamNextChangeUptime = ProcessInfo.processInfo.systemUptime + 1.2
        }
        callbacks.onPetPreferenceChanged(next)
    }

    @objc private func togglePetEnabledMenuAction() {
        var next = petPref
        next.enabled.toggle()
        petPref = next
        if next.enabled {
            loadSelectedPet()
            startAnimationLoop()
            triggerPetReaction(.waving)
        } else {
            stopAnimationLoop()
        }
        refreshLayout()
        callbacks.onPetPreferenceChanged(next)
    }

    @objc private func openCustomPetsFolderMenuAction() {
        callbacks.onOpenCustomPetsFolder()
    }

    @objc private func hideDockMenuAction() {
        callbacks.onHideDock()
    }

    // MARK: - NSMenuDelegate

    func menuNeedsUpdate(_ menu: NSMenu) {
        if menu === mailContextMenu {
            menu.removeAllItems()
            if mailUnreadCount > 0 {
                let previewItem = NSMenuItem(
                    title: "展开最新未读预览（\(mailUnreadCount) 封未读）",
                    action: #selector(previewLatestMailMenuAction),
                    keyEquivalent: ""
                )
                previewItem.target = self
                menu.addItem(previewItem)

                let markReadItem = NSMenuItem(
                    title: "将最新未读设为已读",
                    action: #selector(markLatestMailReadMenuAction),
                    keyEquivalent: ""
                )
                markReadItem.target = self
                markReadItem.isEnabled = (activeMailAlert != nil || latestMail != nil) && !isMarkingMailRead
                menu.addItem(markReadItem)
                menu.addItem(.separator())
            }
            let openItem = NSMenuItem(
                title: "打开邮件工作台",
                action: #selector(openMailWorkspaceMenuAction),
                keyEquivalent: ""
            )
            openItem.target = self
            menu.addItem(openItem)
            return
        }

        guard menu === petContextMenu else { return }
        menu.removeAllItems()

        let petName = activePet?.displayName ?? "桌面伙伴"
        let header = NSMenuItem(title: "\(petName) · Library 桌面伙伴", action: nil, keyEquivalent: "")
        header.isEnabled = false
        menu.addItem(header)
        menu.addItem(.separator())

        let toggleBar = NSMenuItem(
            title: collapsed ? "展开悬浮工具栏" : "收起工具栏（仅保留宠物）",
            action: #selector(toggleCollapseAction),
            keyEquivalent: ""
        )
        toggleBar.target = self
        menu.addItem(toggleBar)

        let launcherItem = NSMenuItem(title: "打开快捷启动器：应用 / 文件 / 剪贴板（⌥Space）", action: #selector(openLauncherAction), keyEquivalent: "")
        launcherItem.target = self
        menu.addItem(launcherItem)

        let clipHistItem = NSMenuItem(title: "打开剪贴板历史（⌥A）", action: #selector(openClipboardHistoryAction), keyEquivalent: "")
        clipHistItem.target = self
        menu.addItem(clipHistItem)

        let chatItem = NSMenuItem(title: "打开随心聊浮窗（⌥S）", action: #selector(openQuickChatAction), keyEquivalent: "")
        chatItem.target = self
        menu.addItem(chatItem)

        let noteItem = NSMenuItem(title: "打开随手记浮窗（⌥N）", action: #selector(openQuickNoteAction), keyEquivalent: "")
        noteItem.target = self
        menu.addItem(noteItem)

        let screenshotItem = NSMenuItem(title: "截屏直问 / 贴图置顶（F1）", action: #selector(captureScreenshotAction), keyEquivalent: "")
        screenshotItem.target = self
        menu.addItem(screenshotItem)

        let pinItem = NSMenuItem(title: "贴图置顶剪贴板最新内容（F3）", action: #selector(pinClipboardImageAction), keyEquivalent: "")
        pinItem.target = self
        menu.addItem(pinItem)

        let recTitle = snapshot.state == .idle ? "开始会议双轨录音" : "停止当前会议录音"
        let recItem = NSMenuItem(
            title: recTitle,
            action: snapshot.state == .idle ? #selector(startRecAction) : #selector(stopRecAction),
            keyEquivalent: ""
        )
        recItem.target = self
        menu.addItem(recItem)

        let clipSelItem = NSMenuItem(title: "静默划词剪藏（⌥C）", action: #selector(clipSelectionAction), keyEquivalent: "")
        clipSelItem.target = self
        menu.addItem(clipSelItem)

        let clipBoardItem = NSMenuItem(title: "收集剪贴板内容（⌥V）", action: #selector(clipClipboardAction), keyEquivalent: "")
        clipBoardItem.target = self
        menu.addItem(clipBoardItem)

        menu.addItem(.separator())

        // Interactive reactions submenu
        let reactMenu = NSMenu(title: "互动动作")
        let customActions = activePet?.interactiveExtraActions ?? []
        if !customActions.isEmpty {
            for act in customActions {
                let it = NSMenuItem(title: act.label, action: #selector(petExtraActionMenuAction(_:)), keyEquivalent: "")
                it.target = self
                it.representedObject = act.id
                it.state = (petStateController.activeExtraActionId == act.id) ? .on : .off
                reactMenu.addItem(it)
            }
            reactMenu.addItem(.separator())
        }
        if activePet?.supportsEdgeDock == true {
            let leftItem = NSMenuItem(title: "吸附到左边缘", action: #selector(dockPetLeftMenuAction), keyEquivalent: "")
            leftItem.target = self
            leftItem.state = (dockedEdge == .left) ? .on : .off
            reactMenu.addItem(leftItem)

            let rightItem = NSMenuItem(title: "吸附到右边缘", action: #selector(dockPetRightMenuAction), keyEquivalent: "")
            rightItem.target = self
            rightItem.state = (dockedEdge == .right) ? .on : .off
            reactMenu.addItem(rightItem)

            if dockedEdge != .none {
                let undockItem = NSMenuItem(title: "离开边缘回到桌面", action: #selector(undockPetMenuAction), keyEquivalent: "")
                undockItem.target = self
                reactMenu.addItem(undockItem)
            }
            reactMenu.addItem(.separator())
        }
        for (title, sel) in [
            ("挥手打招呼", #selector(petReactionWaveAction)),
            ("开心跳一下", #selector(petReactionJumpAction)),
            ("预览：工作中", #selector(petReactionWorkAction)),
            ("预览：待查看", #selector(petReactionReviewAction)),
        ] {
            let it = NSMenuItem(title: title, action: sel, keyEquivalent: "")
            it.target = self
            reactMenu.addItem(it)
        }
        if petStateController.hasActiveOneShot {
            reactMenu.addItem(.separator())
            let stopItem = NSMenuItem(title: "停止当前动作", action: #selector(petStopActionMenuAction), keyEquivalent: "")
            stopItem.target = self
            reactMenu.addItem(stopItem)
        }
        let reactRoot = NSMenuItem(title: "互动动作", action: nil, keyEquivalent: "")
        reactRoot.submenu = reactMenu
        menu.addItem(reactRoot)

        // Pet switcher submenu (supports built-in + ~/.siling-pets + ~/.codex/pets)
        let petsMenu = NSMenu(title: "切换宠物")
        for pkg in petCatalog {
            let suffix = pkg.source == .codex ? "（Codex）" : (pkg.source == .userLibrary ? "（自定义）" : "")
            let it = NSMenuItem(title: "\(pkg.displayName)\(suffix)", action: #selector(selectPetMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = pkg.id
            it.state = (petPref.enabled && petPref.petId == pkg.id) ? .on : .off
            petsMenu.addItem(it)
        }
        petsMenu.addItem(.separator())
        let openFolderItem = NSMenuItem(title: "打开自定义宠物目录（~/.siling-pets）…", action: #selector(openCustomPetsFolderMenuAction), keyEquivalent: "")
        openFolderItem.target = self
        petsMenu.addItem(openFolderItem)
        let petsRoot = NSMenuItem(title: "切换宠物", action: nil, keyEquivalent: "")
        petsRoot.submenu = petsMenu
        menu.addItem(petsRoot)

        // Size submenu
        let sizeMenu = NSMenu(title: "宠物大小")
        for preset in PetSizePreset.allCases {
            let it = NSMenuItem(title: preset.label, action: #selector(selectPetSizeMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = preset.rawValue
            it.state = (petPref.size == preset) ? .on : .off
            sizeMenu.addItem(it)
        }
        let sizeRoot = NSMenuItem(title: "宠物大小", action: nil, keyEquivalent: "")
        sizeRoot.submenu = sizeMenu
        menu.addItem(sizeRoot)

        let gazeItem = NSMenuItem(title: "视线跟随鼠标（16 方向）", action: #selector(togglePetFollowCursorMenuAction), keyEquivalent: "")
        gazeItem.target = self
        gazeItem.state = petPref.followCursor ? .on : .off
        menu.addItem(gazeItem)

        let roamItem = NSMenuItem(title: "桌面自由巡逻（偶发走动）", action: #selector(togglePetRoamMenuAction), keyEquivalent: "")
        roamItem.target = self
        roamItem.state = petPref.roamEnabled ? .on : .off
        menu.addItem(roamItem)

        let edgeSnapItem = NSMenuItem(title: "拖到屏幕边缘自动吸附", action: #selector(togglePetEdgeSnapMenuAction), keyEquivalent: "")
        edgeSnapItem.target = self
        edgeSnapItem.state = petPref.edgeSnapEnabled ? .on : .off
        menu.addItem(edgeSnapItem)

        let idleActionsItem = NSMenuItem(title: "空闲偶发趣味动作", action: #selector(togglePetIdleActionsMenuAction), keyEquivalent: "")
        idleActionsItem.target = self
        idleActionsItem.state = petPref.idleActionsEnabled ? .on : .off
        menu.addItem(idleActionsItem)

        // Rest reminder submenu
        let restMenu = NSMenu(title: "定时休息提醒")
        if centerStageChoreographer.isActive {
            let dismissNowItem = NSMenuItem(title: "结束当前居中休息并返回原位", action: #selector(dismissCenterStageBreakMenuAction), keyEquivalent: "")
            dismissNowItem.target = self
            restMenu.addItem(dismissNowItem)
            restMenu.addItem(.separator())
        }
        let restToggleItem = NSMenuItem(title: "开启定时休息提醒", action: #selector(togglePetRestReminderMenuAction), keyEquivalent: "")
        restToggleItem.target = self
        restToggleItem.state = petPref.restReminderEnabled ? .on : .off
        restMenu.addItem(restToggleItem)

        let openDrawerItem = NSMenuItem(title: "在悬浮窗设置倒计时…", action: #selector(openRestTimerDrawerMenuAction), keyEquivalent: "")
        openDrawerItem.target = self
        restMenu.addItem(openDrawerItem)

        if petPref.restReminderEnabled, let remSec = restReminderRemainingSeconds {
            let formatted = PetRestReminderScheduler.formatCountdown(seconds: TimeInterval(remSec))
            let statusItem = NSMenuItem(title: "剩余倒计时：\(formatted)", action: nil, keyEquivalent: "")
            statusItem.isEnabled = false
            restMenu.addItem(statusItem)
        }
        restMenu.addItem(.separator())

        for mode in [PetRestReminderMode.bubble, .aggressive] {
            let title = (mode == .aggressive)
                ? "模式：居中督促（移至中央 + 休息倒计时弹窗）"
                : "模式：轻量气泡（原位动画提示）"
            let it = NSMenuItem(title: title, action: #selector(selectPetRestModeMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = mode.rawValue
            it.state = (petPref.restReminderMode == mode) ? .on : .off
            restMenu.addItem(it)
        }

        // Break duration submenu (for aggressive center-stage popup)
        let breakDurMenu = NSMenu(title: "每次休息时长")
        for mins in PetRestReminderScheduler.presetBreakDurationMinutes {
            let suffix = (mins == ClipperConfig.defaultPetRestBreakDurationMinutes) ? "（推荐）" : ""
            let it = NSMenuItem(title: "休息 \(mins) 分钟\(suffix)", action: #selector(selectPetRestBreakDurationMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = mins
            it.state = (petPref.restBreakDurationMinutes == mins) ? .on : .off
            breakDurMenu.addItem(it)
        }
        if !PetRestReminderScheduler.presetBreakDurationMinutes.contains(petPref.restBreakDurationMinutes) {
            let customBreakIt = NSMenuItem(
                title: "当前自定义：休息 \(petPref.restBreakDurationMinutes) 分钟",
                action: #selector(selectPetRestBreakDurationMenuAction(_:)),
                keyEquivalent: ""
            )
            customBreakIt.target = self
            customBreakIt.representedObject = petPref.restBreakDurationMinutes
            customBreakIt.state = .on
            breakDurMenu.addItem(customBreakIt)
        }
        let breakDurRoot = NSMenuItem(title: "居中休息时长（当前 \(petPref.restBreakDurationMinutes) 分钟）", action: nil, keyEquivalent: "")
        breakDurRoot.submenu = breakDurMenu
        restMenu.addItem(breakDurRoot)

        // Center-stage reminder action submenu
        let aggActionMenu = NSMenu(title: "居中提醒动作")
        let normalizedAction = ClipperConfig.normalizeRestAggressiveAction(petPref.restAggressiveAction)
        let autoActItem = NSMenuItem(title: "跟随提醒风格（傲娇 / 温柔 / 随机）", action: #selector(selectPetRestAggressiveActionMenuAction(_:)), keyEquivalent: "")
        autoActItem.target = self
        autoActItem.representedObject = ClipperConfig.defaultPetRestAggressiveAction
        autoActItem.state = (normalizedAction == ClipperConfig.defaultPetRestAggressiveAction) ? .on : .off
        aggActionMenu.addItem(autoActItem)
        let interactiveActs = activePet?.interactiveExtraActions ?? []
        if !interactiveActs.isEmpty {
            aggActionMenu.addItem(.separator())
            for act in interactiveActs {
                let it = NSMenuItem(title: act.label, action: #selector(selectPetRestAggressiveActionMenuAction(_:)), keyEquivalent: "")
                it.target = self
                it.representedObject = act.id
                it.state = (normalizedAction == act.id.lowercased()) ? .on : .off
                aggActionMenu.addItem(it)
            }
        }
        aggActionMenu.addItem(.separator())
        for (title, rawId) in [("挥手打招呼", PetAnimationState.waving.rawValue), ("开心跳", PetAnimationState.jumping.rawValue)] {
            let it = NSMenuItem(title: title, action: #selector(selectPetRestAggressiveActionMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = rawId
            it.state = (normalizedAction == rawId) ? .on : .off
            aggActionMenu.addItem(it)
        }
        let aggActionRoot = NSMenuItem(title: "居中提醒动作", action: nil, keyEquivalent: "")
        aggActionRoot.submenu = aggActionMenu
        restMenu.addItem(aggActionRoot)
        restMenu.addItem(.separator())

        for style in [PetRestReminderStyle.tsundere, .gentle, .random] {
            let it = NSMenuItem(title: "风格：\(style.label)", action: #selector(selectPetRestStyleMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = style.rawValue
            it.state = (petPref.restReminderStyle == style) ? .on : .off
            restMenu.addItem(it)
        }
        restMenu.addItem(.separator())

        let presets = PetRestReminderScheduler.presetIntervalMinutes
        for mins in presets {
            let suffix = (mins == ClipperConfig.defaultPetRestReminderIntervalMinutes) ? "（推荐）" : ""
            let it = NSMenuItem(title: "每隔 \(mins) 分钟\(suffix)", action: #selector(selectPetRestIntervalMenuAction(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = mins
            it.state = (petPref.restReminderEnabled && petPref.restReminderIntervalMinutes == mins) ? .on : .off
            restMenu.addItem(it)
        }
        if !presets.contains(petPref.restReminderIntervalMinutes) {
            let customIt = NSMenuItem(
                title: "当前自定义：每隔 \(petPref.restReminderIntervalMinutes) 分钟",
                action: #selector(selectPetRestIntervalMenuAction(_:)),
                keyEquivalent: ""
            )
            customIt.target = self
            customIt.representedObject = petPref.restReminderIntervalMinutes
            customIt.state = petPref.restReminderEnabled ? .on : .off
            restMenu.addItem(customIt)
        }
        restMenu.addItem(.separator())

        let previewAggressiveItem = NSMenuItem(title: "立即试看：居中督促（过场动画 + 倒计时弹窗）", action: #selector(previewPetRestAggressiveMenuAction), keyEquivalent: "")
        previewAggressiveItem.target = self
        restMenu.addItem(previewAggressiveItem)

        let previewTsundereItem = NSMenuItem(title: "立即试看：傲娇提醒休息", action: #selector(previewPetRestTsundereMenuAction), keyEquivalent: "")
        previewTsundereItem.target = self
        restMenu.addItem(previewTsundereItem)

        let previewGentleItem = NSMenuItem(title: "立即试看：温柔端茶休息", action: #selector(previewPetRestGentleMenuAction), keyEquivalent: "")
        previewGentleItem.target = self
        restMenu.addItem(previewGentleItem)

        if petPref.restReminderEnabled {
            let snoozeRestItem = NSMenuItem(title: "稍后 5 分钟提醒", action: #selector(snoozePetRestReminderMenuAction), keyEquivalent: "")
            snoozeRestItem.target = self
            restMenu.addItem(snoozeRestItem)

            let resetRestItem = NSMenuItem(title: "重新开始计时", action: #selector(resetPetRestReminderMenuAction), keyEquivalent: "")
            resetRestItem.target = self
            restMenu.addItem(resetRestItem)
        }

        let restRootTitle = petPref.restReminderEnabled
            ? "定时休息提醒（每 \(petPref.restReminderIntervalMinutes) 分钟 · \(petPref.restReminderMode.shortLabel)）"
            : "定时休息提醒（已关闭）"
        let restRoot = NSMenuItem(title: restRootTitle, action: nil, keyEquivalent: "")
        restRoot.submenu = restMenu
        menu.addItem(restRoot)

        let classicItem = NSMenuItem(title: "关闭宠物形象（切回极简胶囊）", action: #selector(togglePetEnabledMenuAction), keyEquivalent: "")
        classicItem.target = self
        menu.addItem(classicItem)

        menu.addItem(.separator())

        let hideItem = NSMenuItem(title: "隐藏桌面悬浮助手", action: #selector(hideDockMenuAction), keyEquivalent: "")
        hideItem.target = self
        menu.addItem(hideItem)
    }

    // MARK: - NSTextFieldDelegate

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if control === restTimerField {
            if commandSelector == #selector(NSResponder.insertNewline(_:)) {
                applyRestTimerCustomInputAction()
                return true
            }
            if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
                closeRestTimerDrawer(restoreFocus: true)
                return true
            }
            return false
        }
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            submitMarkerAction()
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            cancelMarkerAction()
            return true
        }
        return false
    }

    // MARK: - Press vs Long-Press Drag Handling (with Codex Directional Run!)

    private func setDragVisualState(_ active: Bool, cursorPushed: inout Bool, haptic: Bool = false) {
        dockGlassSurface.isDragging = active
        petSpriteView.isDraggingVisual = active
        petStateController.isDragging = active
        if !active {
            petStateController.dragHorizontalVelocity = 0
            smoothedDragVx = 0
        }
        dockGlassSurface.alphaValue = active ? 0.90 : 1.0
        if active {
            if petPref.enabled {
                hoverExitWork?.cancel()
                hoverExitWork = nil
                isPointerHoveringCompanion = false
                hideBubblePanel(animated: false)
            }
            if !cursorPushed {
                NSCursor.closedHand.push()
                cursorPushed = true
            }
            if haptic {
                NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
            }
        } else if cursorPushed {
            NSCursor.pop()
            cursorPushed = false
        }
        panel.displayIfNeeded()
    }

    private func updateDragLocomotion(cursor: NSPoint, timestamp: TimeInterval) {
        let dt = timestamp - lastDragSampleTime
        if dt > 0.008 {
            let instantVx = (cursor.x - lastDragSamplePoint.x) / CGFloat(dt)
            smoothedDragVx = smoothedDragVx * 0.55 + instantVx * 0.45
            petStateController.dragHorizontalVelocity = smoothedDragVx
            lastDragSamplePoint = cursor
            lastDragSampleTime = timestamp
        }
        if petPref.enabled {
            let stepDt = min(0.08, max(0, timestamp - lastTickUptime))
            lastTickUptime = timestamp
            let frame = petStateController.step(
                dt: stepDt,
                now: timestamp,
                supportsLookDirections: false
            )
            petSpriteView.update(frame: frame)

            // Tactile haptic feedback when crossing into an outer screen edge magnetic snap zone
            if petPref.edgeSnapEnabled && activePet?.supportsEdgeDock == true {
                let candidate = detectCurrentDragEdgeSnap()
                if candidate != lastDragEdgeCandidate {
                    if candidate != .none {
                        NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
                    }
                    lastDragEdgeCandidate = candidate
                }
            }
        }
    }

    private func detectCurrentDragEdgeSnap() -> PetDockedEdge {
        guard petPref.enabled,
              petPref.edgeSnapEnabled,
              activePet?.supportsEdgeDock == true,
              let screen = bestScreen(for: panel.frame) else {
            return .none
        }
        let allFrames = NSScreen.screens.map(\.frame)
        let allowLeft = (activePet?.dockAction(for: .left) != nil)
            && !PetEdgeSnapCalculator.hasAdjacentScreen(to: .left, of: screen.frame, allScreenFrames: allFrames)
        let allowRight = (activePet?.dockAction(for: .right) != nil)
            && !PetEdgeSnapCalculator.hasAdjacentScreen(to: .right, of: screen.frame, allScreenFrames: allFrames)
        let petRectInWin = petSpriteView.convert(petSpriteView.bounds, to: nil)
        let petRectOnScreen = panel.convertToScreen(petRectInWin)
        return PetEdgeSnapCalculator.detectEdgeSnap(
            petRect: petRectOnScreen,
            visibleFrame: screen.visibleFrame,
            currentEdge: dockedEdge,
            allowLeft: allowLeft,
            allowRight: allowRight
        )
    }

    private func isDescendant(_ view: NSView, of ancestor: NSView) -> Bool {
        var cur: NSView? = view
        while let node = cur {
            if node === ancestor { return true }
            cur = node.superview
        }
        return false
    }

    private func enclosingEnabledButton(from view: NSView) -> NSButton? {
        var cur: NSView? = view
        while let node = cur {
            if let btn = node as? NSButton {
                return (btn.isEnabled && !btn.isHidden) ? btn : nil
            }
            cur = node.superview
        }
        return nil
    }

    private func handleLeftMouseDown(_ event: NSEvent) -> Bool {
        if isTrackingInteraction {
            return true
        }
        if centerStageChoreographer.needsHighFrameRate {
            return true
        }
        if event.modifierFlags.contains(.control) {
            return false
        }

        let pointInContainerSuper: NSPoint
        if let superV = containerView.superview {
            pointInContainerSuper = superV.convert(event.locationInWindow, from: nil)
        } else {
            pointInContainerSuper = event.locationInWindow
        }
        guard let hitView = containerView.hitTest(pointInContainerSuper) else {
            return false
        }

        if markerInputOpen && isDescendant(hitView, of: markerField) {
            return false
        }
        if restTimerDrawerOpen && isDescendant(hitView, of: restTimerField) {
            return false
        }

        let hitPet = !petStageContainer.isHidden && isDescendant(hitView, of: petSpriteView)
        let targetButton: NSButton?
        let isPetClickToggle: Bool
        if let btn = enclosingEnabledButton(from: hitView) {
            targetButton = btn
            isPetClickToggle = false
        } else if hitPet {
            targetButton = nil
            isPetClickToggle = true
        } else if collapsed && collapseBtn.isEnabled && !collapseBtn.isHidden {
            targetButton = collapseBtn
            isPetClickToggle = false
        } else {
            targetButton = nil
            isPetClickToggle = false
        }

        isTrackingInteraction = true
        roamTargetCenterX = nil
        petStateController.roamDirection = 0

        var activePressedButton: DockPillButton?
        var dragVisualActive = false
        var didPushDragCursor = false

        func cleanupTrackingVisuals(runPendingRefresh: Bool) {
            if let btn = activePressedButton {
                btn.isExternallyPressed = false
                activePressedButton = nil
            }
            if dragVisualActive {
                setDragVisualState(false, cursorPushed: &didPushDragCursor)
                dragVisualActive = false
            } else if didPushDragCursor {
                NSCursor.pop()
                didPushDragCursor = false
            }
            if isTrackingInteraction {
                isTrackingInteraction = false
            }
            if runPendingRefresh && pendingResizeAfterTracking {
                pendingResizeAfterTracking = false
                refreshLayout()
            }
        }

        defer {
            cleanupTrackingVisuals(runPendingRefresh: true)
        }

        var tracker = DockDragGestureTracker(policy: dragPolicy)
        let startCursor = NSEvent.mouseLocation
        let startOrigin = panel.frame.origin
        let startTime = ProcessInfo.processInfo.systemUptime
        let hardwareButtonWasDown = (NSEvent.pressedMouseButtons & 1) != 0
        lastDragSamplePoint = startCursor
        lastDragSampleTime = startTime
        smoothedDragVx = 0
        lastDragEdgeCandidate = dockedEdge

        let hasActionTarget = (targetButton != nil) || isPetClickToggle
        let initialUpdate = tracker.beginPress(
            at: startCursor,
            windowOrigin: startOrigin,
            timestamp: startTime,
            hasActionTarget: hasActionTarget
        )
        switch initialUpdate {
        case .enteredDrag:
            dragVisualActive = true
            setDragVisualState(true, cursorPushed: &didPushDragCursor, haptic: false)
        case .unchanged, .moved:
            if let btn = targetButton as? DockPillButton {
                activePressedButton = btn
                btn.isExternallyPressed = true
                panel.displayIfNeeded()
            }
        }

        var outcome: DockPressDragOutcome = .none
        let eventMask: NSEvent.EventTypeMask = [.leftMouseDragged, .leftMouseUp, .rightMouseDown, .keyDown]

        while tracker.phase != .idle {
            let now = ProcessInfo.processInfo.systemUptime
            let untilDate: Date
            if let remaining = tracker.remainingLongPressInterval(at: now) {
                untilDate = Date(timeIntervalSinceNow: max(0.001, remaining))
            } else {
                untilDate = Date(timeIntervalSinceNow: 0.035)
            }

            guard let nextEvent = NSApp.nextEvent(
                matching: eventMask,
                until: untilDate,
                inMode: .eventTracking,
                dequeue: true
            ) else {
                let tickNow = ProcessInfo.processInfo.systemUptime
                let cursor = NSEvent.mouseLocation
                if hardwareButtonWasDown && (NSEvent.pressedMouseButtons & 1) == 0 {
                    if tracker.phase == .dragging {
                        outcome = tracker.handleRelease(at: cursor, timestamp: tickNow)
                    } else {
                        _ = tracker.cancel()
                        outcome = .none
                    }
                    break
                }
                if case .enteredDrag(let newOrigin) = tracker.handleTick(at: cursor, timestamp: tickNow) {
                    if let btn = activePressedButton {
                        btn.isExternallyPressed = false
                        activePressedButton = nil
                    }
                    dragVisualActive = true
                    setDragVisualState(true, cursorPushed: &didPushDragCursor, haptic: true)
                    panel.setFrameOrigin(newOrigin)
                } else if tracker.phase == .dragging {
                    // Decay horizontal velocity smoothly when pointer pauses mid-drag
                    smoothedDragVx *= 0.6
                    petStateController.dragHorizontalVelocity = smoothedDragVx
                    if case .moved(let newOrigin) = tracker.handleDrag(to: cursor, timestamp: tickNow),
                       panel.frame.origin != newOrigin {
                        panel.setFrameOrigin(newOrigin)
                    }
                    updateDragLocomotion(cursor: cursor, timestamp: tickNow)
                }
                continue
            }

            let eventNow = ProcessInfo.processInfo.systemUptime
            switch nextEvent.type {
            case .leftMouseDragged:
                let cursor = NSEvent.mouseLocation
                switch tracker.handleDrag(to: cursor, timestamp: eventNow) {
                case .unchanged:
                    break
                case .enteredDrag(let newOrigin):
                    if let btn = activePressedButton {
                        btn.isExternallyPressed = false
                        activePressedButton = nil
                    }
                    dragVisualActive = true
                    setDragVisualState(true, cursorPushed: &didPushDragCursor, haptic: true)
                    panel.setFrameOrigin(newOrigin)
                    updateDragLocomotion(cursor: cursor, timestamp: eventNow)
                case .moved(let newOrigin):
                    panel.setFrameOrigin(newOrigin)
                    updateDragLocomotion(cursor: cursor, timestamp: eventNow)
                }

            case .leftMouseUp:
                let cursor = NSEvent.mouseLocation
                outcome = tracker.handleRelease(at: cursor, timestamp: eventNow)

            case .keyDown:
                if nextEvent.keyCode == 53 {
                    if let restoreOrigin = tracker.cancel() {
                        panel.setFrameOrigin(restoreOrigin)
                    }
                    outcome = .none
                }

            case .rightMouseDown:
                if tracker.phase == .pendingAction {
                    _ = tracker.cancel()
                    outcome = .none
                }

            default:
                break
            }
        }

        cleanupTrackingVisuals(runPendingRefresh: false)
        pendingResizeAfterTracking = false

        switch outcome {
        case .finishedDrag(let finalOrigin):
            panel.setFrameOrigin(finalOrigin)
            if centerStageChoreographer.isActive {
                cancelCenterStageImmediately(restoreHomePosition: false)
            }
            // Update anchor immediately to the released drop coordinates before any layout pass.
            savedAnchorPoint = currentPetAnchorOnScreen()
            if petPref.enabled && petPref.edgeSnapEnabled && activePet?.supportsEdgeDock == true {
                let targetEdge = detectCurrentDragEdgeSnap()
                if targetEdge != dockedEdge {
                    setDockedEdge(targetEdge, nudgeInwardOnUndock: false)
                } else {
                    ensureOnScreen()
                    saveAnchorAndOrigin()
                    refreshLayout()
                }
            } else {
                ensureOnScreen()
                saveAnchorAndOrigin()
                refreshLayout()
            }
        case .triggerShortPressAction:
            if centerStageChoreographer.isShowingPopup {
                NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
                if restBreakPopup.isVisible {
                    panel.order(.above, relativeTo: restBreakPopup.windowNumber)
                }
            } else if isPetClickToggle {
                toggleCollapseAction()
            } else if let btn = targetButton, btn.isEnabled, !btn.isHidden, let action = btn.action {
                NSApp.sendAction(action, to: btn.target, from: btn)
            }
        case .none:
            if petPref.enabled {
                refreshLayout()
            }
        }

        return true
    }

    // MARK: - Frame & Anchor Persistence

    func windowDidMove(_ notification: Notification) {
        if !isTrackingInteraction && petStateController.roamDirection == 0 && !centerStageChoreographer.isActive && !centerStageCanvasExpanded {
            saveAnchorAndOrigin()
            if petPref.enabled && bubblePanel.isVisible {
                positionAndShowBubblePanel(animated: false)
            }
        }
    }

    private func saveAnchorAndOrigin() {
        let anchor = currentPetAnchorOnScreen()
        savedAnchorPoint = anchor
        UserDefaults.standard.set(NSStringFromPoint(anchor), forKey: Self.anchorDefaultsKey)
        UserDefaults.standard.set(NSStringFromPoint(panel.frame.origin), forKey: Self.originDefaultsKey)
    }

    private func restorePositionOrDefault() {
        if let anchorStr = UserDefaults.standard.string(forKey: Self.anchorDefaultsKey) {
            let anchor = NSPointFromString(anchorStr)
            savedAnchorPoint = anchor
            if let origStr = UserDefaults.standard.string(forKey: Self.originDefaultsKey) {
                panel.setFrameOrigin(NSPointFromString(origStr))
                ensureOnScreen()
                return
            }
        } else if let str = UserDefaults.standard.string(forKey: Self.originDefaultsKey) {
            let pt = NSPointFromString(str)
            panel.setFrameOrigin(pt)
            ensureOnScreen()
            savedAnchorPoint = currentPetAnchorOnScreen()
            return
        }
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let x = screen.maxX - panel.frame.width - 28
        let y = screen.minY + 36
        panel.setFrameOrigin(NSPoint(x: x, y: y))
        savedAnchorPoint = currentPetAnchorOnScreen()
    }

    private func bestScreen(for frame: NSRect) -> NSScreen? {
        let center = NSPoint(x: frame.midX, y: frame.midY)
        if let containing = NSScreen.screens.first(where: { $0.frame.contains(center) }) {
            return containing
        }
        var best: NSScreen?
        var bestArea: CGFloat = 0
        for screen in NSScreen.screens {
            let overlap = screen.visibleFrame.intersection(frame)
            if !overlap.isNull {
                let area = overlap.width * overlap.height
                if area > bestArea {
                    bestArea = area
                    best = screen
                }
            }
        }
        return best ?? NSScreen.main ?? NSScreen.screens.first
    }

    private func ensureOnScreen() {
        guard let screen = bestScreen(for: panel.frame) else {
            return
        }
        let vis = screen.visibleFrame
        if petPref.enabled && !petStageContainer.isHidden {
            containerView.layoutSubtreeIfNeeded()
            let petRectInWin = petSpriteView.convert(petSpriteView.bounds, to: nil)
            if dockedEdge != .none {
                // Dialogue bubble lives in its own panel, so the docked pet stays 100% flush on the edge.
                let targetOrigin = PetEdgeSnapCalculator.dockedPanelOrigin(
                    panelFrame: panel.frame,
                    petRectInWindow: petRectInWin,
                    visibleFrame: vis,
                    edge: dockedEdge,
                    hasInteractiveOverlay: false
                )
                panel.setFrameOrigin(targetOrigin)
                return
            }
            // Clamp by the character's visual sprite rect (never pushed inward by any bubble/dock).
            var origin = panel.frame.origin
            let petMaxX = origin.x + petRectInWin.maxX
            let petMinX = origin.x + petRectInWin.minX
            let petMaxY = origin.y + petRectInWin.maxY
            let petMinY = origin.y + petRectInWin.minY
            if petMaxX > vis.maxX { origin.x -= (petMaxX - vis.maxX) }
            if petMinX < vis.minX { origin.x += (vis.minX - petMinX) }
            if petMaxY > vis.maxY { origin.y -= (petMaxY - vis.maxY) }
            if petMinY < vis.minY { origin.y += (vis.minY - petMinY) }
            panel.setFrameOrigin(origin)
            return
        }
        var origin = panel.frame.origin
        if origin.x + panel.frame.width > vis.maxX { origin.x = vis.maxX - panel.frame.width - 4 }
        if origin.x < vis.minX { origin.x = vis.minX + 4 }
        if origin.y + panel.frame.height > vis.maxY { origin.y = vis.maxY - panel.frame.height - 4 }
        if origin.y < vis.minY { origin.y = vis.minY + 4 }
        panel.setFrameOrigin(origin)
    }
}
