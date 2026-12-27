import AppKit
import CoreGraphics
import SilingCore

extension NSColor {
    /// Exact Siling Logo Crimson (#E02424) for native floating dock accents & borders.
    static let silingCrimson = NSColor(srgbRed: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 1.0)
    static let silingRestTeal = NSColor(srgbRed: 0.12, green: 0.72, blue: 0.56, alpha: 1.0)
    static let silingTsundereRose = NSColor(srgbRed: 0.94, green: 0.34, blue: 0.44, alpha: 1.0)
}

final class DockPanel: NSPanel {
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

final class PassthroughContainerView: NSView {
    override var isOpaque: Bool { false }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        return hit === self ? nil : hit
    }
}

final class DropContainerView: NSView {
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
final class GlassSurfaceView: NSView {
    let effectView = NSVisualEffectView()
    let contentContainer = NSView()
    let maskLayer = CAShapeLayer()
    let borderLayer = CAShapeLayer()
    let highlightLayer = CAShapeLayer()

    var contentLeadingConstraint: NSLayoutConstraint!
    var contentTrailingConstraint: NSLayoutConstraint!
    var contentTopConstraint: NSLayoutConstraint!
    var contentBottomConstraint: NSLayoutConstraint!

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
    func makeBubblePath(in rect: CGRect, inset: CGFloat) -> CGPath {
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

    func updateSurfaceGeometry() {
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

    func updateBorderColors() {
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
final class DockPillButton: NSButton {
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

    var isNativeHighlighted: Bool = false
    var isHovered: Bool = false
    var trackingArea: NSTrackingArea?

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

final class LevelBarView: NSView {
    var level: CGFloat = 0
    let labelText: String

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
