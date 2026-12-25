import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit
import SilingCore
import Vision

enum ScreenshotFinishAction {
    case askQuickChat(CGImage, NSRect, CapturedImageOrigin)
    case pin(CGImage, NSRect, CapturedImageOrigin)
    case sendToClip(CGImage, NSRect, CapturedImageOrigin)
    case copy(CGImage, CapturedImageOrigin)
    case save(CGImage, CapturedImageOrigin)
    case copiedColorHex(String)
}

private enum CapturePhase {
    case hovering
    case draggingNew(anchor: NSPoint)
    case selected
    case movingSelection(startMouse: NSPoint, initialRect: NSRect)
    case resizingSelection(handle: ResizeHandle, startMouse: NSPoint, initialRect: NSRect)
    case drawingAnnotation(tool: AnnotationToolKind, anchor: NSPoint)
    case erasingAnnotation
}

private enum ResizeHandle: CaseIterable {
    case topLeft, top, topRight, right, bottomRight, bottom, bottomLeft, left

    var cursor: NSCursor {
        switch self {
        case .top, .bottom: return .resizeUpDown
        case .left, .right: return .resizeLeftRight
        default: return .crosshair
        }
    }
}

private final class InlineAnnotationTextView: NSTextView {
    var onCommit: (() -> Void)?
    var onContentChanged: (() -> Void)?

    override func keyDown(with event: NSEvent) {
        // Respect active IME composition (e.g. Chinese Pinyin candidate bar)
        if hasMarkedText() {
            super.keyDown(with: event)
            return
        }
        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if event.keyCode == 53 { // Esc commits current text without cancelling capture
            onCommit?()
            return
        }
        if event.keyCode == 36 || event.keyCode == 76 {
            if mods.contains(.shift) {
                super.keyDown(with: event)
                return
            }
            onCommit?()
            return
        }
        super.keyDown(with: event)
    }

    override func didChangeText() {
        super.didChangeText()
        onContentChanged?()
    }
}

private final class AnnotationOverlayView: NSView {
    let sourceImage: CGImage
    weak var store: ScreenshotAnnotationStore?
    var clipRect: NSRect?

    init(frame: NSRect, sourceImage: CGImage) {
        self.sourceImage = sourceImage
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        layer?.zPosition = 20
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func draw(_ dirtyRect: NSRect) {
        guard let store,
              !store.isEmpty,
              let clipRect,
              clipRect.width >= 2,
              clipRect.height >= 2,
              let ctx = NSGraphicsContext.current?.cgContext else {
            return
        }
        ctx.saveGState()
        ctx.clip(to: clipRect)
        for item in store.items {
            ScreenshotAnnotationRenderer.draw(
                item,
                in: ctx,
                sourceImage: sourceImage,
                imageLogicalFrame: bounds
            )
        }
        if let draft = store.activeDraft {
            ScreenshotAnnotationRenderer.draw(
                draft,
                in: ctx,
                sourceImage: sourceImage,
                imageLogicalFrame: bounds
            )
        }
        ctx.restoreGState()
    }
}

private final class ScreenshotOverlayPanel: NSPanel {
    var onKeyEvent: ((NSEvent) -> Bool)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func keyDown(with event: NSEvent) {
        if let tv = firstResponder as? InlineAnnotationTextView {
            tv.keyDown(with: event)
            return
        }
        if let onKeyEvent, onKeyEvent(event) {
            return
        }
        super.keyDown(with: event)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        // F3 always triggers instant Pin even while an inline text editor is active
        if event.keyCode == 99 {
            if let onKeyEvent, onKeyEvent(event) {
                return true
            }
        }
        if let tv = firstResponder as? InlineAnnotationTextView {
            let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            let chars = (event.charactersIgnoringModifiers ?? "").lowercased()
            if tv.hasMarkedText() {
                return super.performKeyEquivalent(with: event)
            }
            if event.keyCode == 53 {
                tv.onCommit?()
                return true
            }
            if (event.keyCode == 36 || event.keyCode == 76), mods.contains(.command) {
                tv.onCommit?()
                return true
            }
            // Guarantee standard Cmd+A/C/V/X/Z editing inside the inline text box on borderless panels
            if mods == .command {
                switch chars {
                case "a": tv.selectAll(nil); return true
                case "c": tv.copy(nil); return true
                case "v": tv.paste(nil); return true
                case "x": tv.cut(nil); return true
                case "z": tv.undoManager?.undo(); return true
                default: break
                }
            }
            if mods == [.command, .shift], chars == "z" {
                tv.undoManager?.redo()
                return true
            }
            if mods.isEmpty || mods == .shift {
                return false
            }
        }
        if let onKeyEvent, onKeyEvent(event) {
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    override func cancelOperation(_ sender: Any?) {
        if let tv = firstResponder as? InlineAnnotationTextView {
            if !tv.hasMarkedText() {
                tv.onCommit?()
            }
            return
        }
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
    }
}

private final class ScreenshotCanvasView: NSView {
    let cgImage: CGImage
    let displayFrame: NSRect
    let backingScale: CGFloat

    var activeRectLocal: NSRect? {
        didSet {
            updateVisualLayers()
        }
    }
    var isSelectionLocked: Bool = false {
        didSet {
            updateVisualLayers()
        }
    }
    var hoverBadgeSuffix: String = "" {
        didSet {
            updateBadgeText()
        }
    }
    var cursorLocal: NSPoint = .zero {
        didSet {
            updateLoupe()
        }
    }
    var showLoupe: Bool = true {
        didSet {
            loupeContainer.isHidden = !showLoupe
            if showLoupe { updateLoupe() }
        }
    }

    var onMouseMoved: ((NSPoint) -> Void)?
    var onMouseDown: ((NSEvent, NSPoint) -> Void)?
    var onMouseDragged: ((NSEvent, NSPoint) -> Void)?
    var onMouseUp: ((NSEvent, NSPoint) -> Void)?
    var onRightMouseDown: ((NSEvent) -> Void)?
    var onScrollWheel: ((NSEvent) -> Void)?

    private let dimLayer = CAShapeLayer()
    private let annotationOverlayView: AnnotationOverlayView
    private let borderLayer = CAShapeLayer()
    private let glowBorderLayer = CAShapeLayer()
    private var handleLayers: [ResizeHandle: CALayer] = [:]
    private let sizeBadge = NSVisualEffectView()
    private let sizeBadgeLabel = NSTextField(labelWithString: "")

    var annotationStore: ScreenshotAnnotationStore? {
        get { annotationOverlayView.store }
        set {
            annotationOverlayView.store = newValue
            annotationOverlayView.needsDisplay = true
        }
    }

    func redrawAnnotations() {
        annotationOverlayView.clipRect = activeRectLocal
        annotationOverlayView.needsDisplay = true
    }

    private let loupeContainer = NSView()
    private let loupeImageLayer = CALayer()
    private let loupeCrosshairH = CALayer()
    private let loupeCrosshairV = CALayer()
    private let loupeMetaLabel = NSTextField(labelWithString: "")
    private let loupeColorDot = CALayer()
    private var trackingArea: NSTrackingArea?
    private(set) var currentHexColor: String = ""
    var preferredCursor: NSCursor = .crosshair {
        didSet {
            if oldValue !== preferredCursor {
                window?.invalidateCursorRects(for: self)
            }
        }
    }

    private static let silingAccent = NSColor(srgbRed: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 1.0)
    private static let snapCyan = NSColor(srgbRed: 0.16, green: 0.78, blue: 0.96, alpha: 1.0)

    init(cgImage: CGImage, displayFrame: NSRect, backingScale: CGFloat) {
        self.cgImage = cgImage
        self.displayFrame = displayFrame
        self.backingScale = max(1.0, backingScale)
        self.annotationOverlayView = AnnotationOverlayView(
            frame: NSRect(origin: .zero, size: displayFrame.size),
            sourceImage: cgImage
        )
        super.init(frame: NSRect(origin: .zero, size: displayFrame.size))

        wantsLayer = true
        layer?.contents = cgImage
        layer?.contentsGravity = .resize

        dimLayer.fillRule = .evenOdd
        dimLayer.fillColor = NSColor.black.withAlphaComponent(0.38).cgColor
        dimLayer.frame = bounds
        dimLayer.zPosition = 10
        layer?.addSublayer(dimLayer)

        annotationOverlayView.autoresizingMask = [.width, .height]
        addSubview(annotationOverlayView)

        glowBorderLayer.fillColor = nil
        glowBorderLayer.lineWidth = 3.0
        glowBorderLayer.strokeColor = NSColor.white.withAlphaComponent(0.28).cgColor
        glowBorderLayer.isHidden = true
        glowBorderLayer.zPosition = 30
        layer?.addSublayer(glowBorderLayer)

        borderLayer.fillColor = nil
        borderLayer.lineWidth = 1.6
        borderLayer.strokeColor = Self.snapCyan.cgColor
        borderLayer.isHidden = true
        borderLayer.zPosition = 31
        layer?.addSublayer(borderLayer)

        for handle in ResizeHandle.allCases {
            let dot = CALayer()
            dot.bounds = CGRect(x: 0, y: 0, width: 8, height: 8)
            dot.cornerRadius = 4
            dot.backgroundColor = NSColor.white.cgColor
            dot.borderWidth = 1.5
            dot.borderColor = Self.silingAccent.cgColor
            dot.shadowColor = NSColor.black.cgColor
            dot.shadowOpacity = 0.35
            dot.shadowRadius = 2
            dot.shadowOffset = .zero
            dot.isHidden = true
            dot.zPosition = 35
            layer?.addSublayer(dot)
            handleLayers[handle] = dot
        }

        // Size & detection badge
        sizeBadge.material = .hudWindow
        sizeBadge.blendingMode = .withinWindow
        sizeBadge.state = .active
        sizeBadge.wantsLayer = true
        sizeBadge.layer?.cornerRadius = 7
        sizeBadge.layer?.masksToBounds = true
        sizeBadge.layer?.borderWidth = 0.5
        sizeBadge.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor
        sizeBadge.layer?.zPosition = 40
        sizeBadge.isHidden = true

        sizeBadgeLabel.font = .monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        sizeBadgeLabel.textColor = .white
        sizeBadgeLabel.translatesAutoresizingMaskIntoConstraints = false
        sizeBadge.addSubview(sizeBadgeLabel)
        NSLayoutConstraint.activate([
            sizeBadgeLabel.leadingAnchor.constraint(equalTo: sizeBadge.leadingAnchor, constant: 8),
            sizeBadgeLabel.trailingAnchor.constraint(equalTo: sizeBadge.trailingAnchor, constant: -8),
            sizeBadgeLabel.topAnchor.constraint(equalTo: sizeBadge.topAnchor, constant: 3),
            sizeBadgeLabel.bottomAnchor.constraint(equalTo: sizeBadge.bottomAnchor, constant: -3),
        ])
        addSubview(sizeBadge)

        configureLoupe()
        updateVisualLayers()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: preferredCursor)
    }

    override func cursorUpdate(with event: NSEvent) {
        preferredCursor.set()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = trackingArea {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingArea = area
    }

    private func configureLoupe() {
        loupeContainer.wantsLayer = true
        loupeContainer.frame = NSRect(x: 0, y: 0, width: 124, height: 108)
        loupeContainer.layer?.cornerRadius = 10
        loupeContainer.layer?.masksToBounds = true
        loupeContainer.layer?.backgroundColor = NSColor(white: 0.08, alpha: 0.90).cgColor
        loupeContainer.layer?.borderWidth = 1.0
        loupeContainer.layer?.borderColor = NSColor.white.withAlphaComponent(0.26).cgColor
        loupeContainer.layer?.zPosition = 50
        loupeContainer.isHidden = true

        loupeImageLayer.frame = CGRect(x: 4, y: 28, width: 116, height: 76)
        loupeImageLayer.cornerRadius = 6
        loupeImageLayer.masksToBounds = true
        loupeImageLayer.magnificationFilter = .nearest
        loupeImageLayer.minificationFilter = .nearest
        loupeContainer.layer?.addSublayer(loupeImageLayer)

        loupeCrosshairH.frame = CGRect(x: 4, y: 28 + 37.5, width: 116, height: 1)
        loupeCrosshairH.backgroundColor = Self.silingAccent.withAlphaComponent(0.75).cgColor
        loupeContainer.layer?.addSublayer(loupeCrosshairH)

        loupeCrosshairV.frame = CGRect(x: 4 + 57.5, y: 28, width: 1, height: 76)
        loupeCrosshairV.backgroundColor = Self.silingAccent.withAlphaComponent(0.75).cgColor
        loupeContainer.layer?.addSublayer(loupeCrosshairV)

        loupeColorDot.frame = CGRect(x: 8, y: 8, width: 12, height: 12)
        loupeColorDot.cornerRadius = 3
        loupeColorDot.borderWidth = 0.75
        loupeColorDot.borderColor = NSColor.white.withAlphaComponent(0.45).cgColor
        loupeContainer.layer?.addSublayer(loupeColorDot)

        loupeMetaLabel.font = .monospacedSystemFont(ofSize: 10, weight: .medium)
        loupeMetaLabel.textColor = NSColor.white.withAlphaComponent(0.92)
        loupeMetaLabel.frame = CGRect(x: 25, y: 5, width: 96, height: 17)
        loupeMetaLabel.lineBreakMode = .byTruncatingTail
        loupeContainer.addSubview(loupeMetaLabel)

        addSubview(loupeContainer)
    }

    func updateVisualLayers() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)

        let fullPath = CGMutablePath()
        fullPath.addRect(bounds)
        if let rect = activeRectLocal, rect.width >= 2, rect.height >= 2 {
            fullPath.addRect(rect)
            dimLayer.path = fullPath

            let strokeRect = rect.insetBy(dx: -0.5, dy: -0.5)
            let rectPath = CGPath(rect: strokeRect, transform: nil)
            borderLayer.path = rectPath
            borderLayer.strokeColor = (isSelectionLocked ? Self.silingAccent : Self.snapCyan).cgColor
            borderLayer.lineWidth = isSelectionLocked ? 1.8 : 2.0
            borderLayer.isHidden = false

            glowBorderLayer.path = rectPath
            glowBorderLayer.isHidden = false

            let pts = handlePositions(for: rect)
            for (handle, dot) in handleLayers {
                dot.isHidden = !isSelectionLocked
                if let p = pts[handle] {
                    dot.position = p
                }
            }

            updateBadgeText()
            positionSizeBadge(for: rect)
            sizeBadge.isHidden = false
        } else {
            dimLayer.path = fullPath
            borderLayer.isHidden = true
            glowBorderLayer.isHidden = true
            for dot in handleLayers.values {
                dot.isHidden = true
            }
            sizeBadge.isHidden = true
        }

        CATransaction.commit()

        annotationOverlayView.clipRect = activeRectLocal
        if let store = annotationOverlayView.store, !store.isEmpty {
            annotationOverlayView.needsDisplay = true
        }
    }

    private func updateBadgeText() {
        guard let rect = activeRectLocal, rect.width >= 2, rect.height >= 2 else {
            sizeBadge.isHidden = true
            return
        }
        let pxW = Int(round(rect.width * backingScale))
        let pxH = Int(round(rect.height * backingScale))
        if hoverBadgeSuffix.isEmpty {
            sizeBadgeLabel.stringValue = "\(pxW) × \(pxH)"
        } else {
            sizeBadgeLabel.stringValue = "\(pxW) × \(pxH) · \(hoverBadgeSuffix)"
        }
        sizeBadge.layoutSubtreeIfNeeded()
        positionSizeBadge(for: rect)
    }

    private func positionSizeBadge(for rect: NSRect) {
        let fitting = sizeBadge.fittingSize
        let badgeW = max(68, ceil(fitting.width))
        let badgeH = max(22, ceil(fitting.height))
        var x = rect.minX
        var y = rect.maxY + 6
        if y + badgeH > bounds.maxY - 6 {
            y = max(6, rect.maxY - badgeH - 6)
        }
        x = max(6, min(x, bounds.maxX - badgeW - 6))
        sizeBadge.frame = NSRect(x: round(x), y: round(y), width: badgeW, height: badgeH)
    }

    private func updateLoupe() {
        guard showLoupe, bounds.contains(cursorLocal) else {
            loupeContainer.isHidden = true
            return
        }
        loupeContainer.isHidden = false

        let scaleX = CGFloat(cgImage.width) / max(1, bounds.width)
        let scaleY = CGFloat(cgImage.height) / max(1, bounds.height)
        let pxX = Int(round(cursorLocal.x * scaleX))
        let pxY = Int(round((bounds.height - cursorLocal.y) * scaleY))

        let sampleW = 29
        let sampleH = 19
        let cropX = max(0, min(cgImage.width - sampleW, pxX - sampleW / 2))
        let cropY = max(0, min(cgImage.height - sampleH, pxY - sampleH / 2))
        let cropRect = CGRect(
            x: cropX,
            y: cropY,
            width: min(sampleW, cgImage.width),
            height: min(sampleH, cgImage.height)
        )
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if let zoomed = cgImage.cropping(to: cropRect) {
            loupeImageLayer.contents = zoomed
        }
        if let hex = ScreenshotStaging.sampleHexColor(in: cgImage, pixelX: pxX, pixelY: pxY) {
            currentHexColor = hex
            loupeMetaLabel.stringValue = "\(hex) [C]"
            if let rgb = parseHexColor(hex) {
                loupeColorDot.backgroundColor = rgb.cgColor
            }
        }
        CATransaction.commit()

        let w = loupeContainer.frame.width
        let h = loupeContainer.frame.height
        let offset: CGFloat = 18
        var lx = cursorLocal.x + offset
        var ly = cursorLocal.y - h - offset
        if lx + w > bounds.maxX - 8 {
            lx = cursorLocal.x - w - offset
        }
        if ly < 8 {
            ly = cursorLocal.y + offset
        }
        loupeContainer.frame.origin = NSPoint(x: round(lx), y: round(ly))
    }

    private func parseHexColor(_ hex: String) -> NSColor? {
        guard hex.hasPrefix("#"), hex.count == 7,
              let v = UInt32(hex.dropFirst(), radix: 16) else { return nil }
        return NSColor(
            srgbRed: CGFloat((v >> 16) & 0xFF) / 255.0,
            green: CGFloat((v >> 8) & 0xFF) / 255.0,
            blue: CGFloat(v & 0xFF) / 255.0,
            alpha: 1.0
        )
    }

    func handlePositions(for rect: NSRect) -> [ResizeHandle: NSPoint] {
        [
            .topLeft: NSPoint(x: rect.minX, y: rect.maxY),
            .top: NSPoint(x: rect.midX, y: rect.maxY),
            .topRight: NSPoint(x: rect.maxX, y: rect.maxY),
            .right: NSPoint(x: rect.maxX, y: rect.midY),
            .bottomRight: NSPoint(x: rect.maxX, y: rect.minY),
            .bottom: NSPoint(x: rect.midX, y: rect.minY),
            .bottomLeft: NSPoint(x: rect.minX, y: rect.minY),
            .left: NSPoint(x: rect.minX, y: rect.midY),
        ]
    }

    func hitTestHandle(at point: NSPoint) -> ResizeHandle? {
        guard isSelectionLocked, let rect = activeRectLocal else { return nil }
        let hitRadius: CGFloat = 8.0
        for (handle, center) in handlePositions(for: rect) {
            if abs(point.x - center.x) <= hitRadius && abs(point.y - center.y) <= hitRadius {
                return handle
            }
        }
        return nil
    }

    override func mouseMoved(with event: NSEvent) {
        let local = convert(event.locationInWindow, from: nil)
        cursorLocal = local
        onMouseMoved?(local)
    }

    override func mouseDown(with event: NSEvent) {
        let local = convert(event.locationInWindow, from: nil)
        cursorLocal = local
        onMouseDown?(event, local)
    }

    override func mouseDragged(with event: NSEvent) {
        let local = convert(event.locationInWindow, from: nil)
        cursorLocal = local
        onMouseDragged?(event, local)
    }

    override func mouseUp(with event: NSEvent) {
        let local = convert(event.locationInWindow, from: nil)
        cursorLocal = local
        onMouseUp?(event, local)
    }

    override func rightMouseDown(with event: NSEvent) {
        onRightMouseDown?(event)
    }

    override func scrollWheel(with event: NSEvent) {
        onScrollWheel?(event)
    }
}

/// Snipaste-inspired ultra-low-latency macOS screenshot capture overlay with:
/// - Hardware-accelerated ScreenCaptureKit freeze-frame (active display first)
/// - 3-tier automatic box recognition:
///   1. Instant `CGWindowListCopyWindowInfo` window z-stack (0ms)
///   2. Live per-PID `AXUIElementCopyElementAtPosition` UI sub-element hierarchy (non-blocking, `Tab`/scroll depth cycling)
///   3. Async `VNDetectRectanglesRequest` figure/chart box detection for PDFs & images
/// - Floating frosted-glass action bar: Ask Quick Chat / Pin on Screen / Quick Clip / Copy / Save
final class ScreenshotCaptureController: NSObject {
    struct Callbacks {
        let onFinish: (ScreenshotFinishAction) -> Void
        let onCancel: () -> Void
        let onToast: (String, TimeInterval) -> Void
    }

    private struct DisplaySpec: Sendable {
        let displayID: CGDirectDisplayID
        let frame: CGRect
        let backingScale: CGFloat
    }

    private struct DisplaySession {
        let spec: DisplaySpec
        let cgImage: CGImage
        let panel: ScreenshotOverlayPanel
        let canvas: ScreenshotCanvasView
        var edgeBoxes: [SnapBoxCandidate]
        var visionBoxes: [SnapBoxCandidate]
    }

    private final class AXPrewarmCache: @unchecked Sendable {
        private let lock = NSLock()
        private var warmedPIDs: Set<pid_t> = []

        func markIfNeeded(_ pid: pid_t) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if warmedPIDs.contains(pid) { return false }
            warmedPIDs.insert(pid)
            return true
        }
    }

    private static let axPrewarmCache = AXPrewarmCache()

    private let callbacks: Callbacks
    private let axQueue = DispatchQueue(label: "com.siling.screenshot.ax", qos: .userInteractive)
    private let visionQueue = DispatchQueue(label: "com.siling.screenshot.vision", qos: .userInitiated)

    private var sessions: [CGDirectDisplayID: DisplaySession] = [:]
    private var activeDisplayID: CGDirectDisplayID = 0
    private var primaryScreenHeight: CGFloat = 900
    private var zOrderedWindows: [SnapBoxCandidate] = []
    private var frontmostOrigin = CapturedImageOrigin()
    private var autoDetectElements = true

    private var phase: CapturePhase = .hovering
    private var currentHierarchy: [SnapBoxCandidate] = []
    private var preferredDepthIndex: Int = 0
    private var userLockedDepth: Bool = false
    private var lastPickedWindowNumber: Int = 0
    private var lastPickedRect: CGRect?
    private var lastHoverGlobalPoint: NSPoint = .zero
    private var lastAxQueryPoint: NSPoint = .zero
    private var axGeneration: UInt64 = 0
    private var lastAxCandidates: [SnapBoxCandidate] = []
    private var axBoxPoolByWindow: [Int: [SnapBoxCandidate]] = [:]

    private var actionBar: NSVisualEffectView?
    private var styleBar: NSVisualEffectView?
    private weak var undoButton: NSButton?
    private weak var redoButton: NSButton?
    private weak var clearAllButton: NSButton?
    private var isCapturing = false

    // MARK: - Snipaste-style Annotation State
    private let annotationStore = ScreenshotAnnotationStore()
    private var activeTool: AnnotationToolKind = .none
    private var lastShapeTool: AnnotationToolKind = .rectangle
    private var shapeFilled: Bool = false
    private var lastArrowTool: AnnotationToolKind = .arrow
    private var lastMosaicTool: AnnotationToolKind = .mosaic
    private var selectedColor: AnnotationColor = .crimson
    private var strokePresetIndex: Int = 1
    private var customStrokeWidth: CGFloat?
    private var customFontSize: CGFloat?
    private var customMosaicIntensity: CGFloat?

    private var activeTextBoxContainer: NSView?
    private var activeTextView: InlineAnnotationTextView?
    private var activeTextOrigin: CGPoint = .zero

    private static let presetStrokeWidths: [CGFloat] = [2.5, 4.0, 6.5]
    private static let presetFontSizes: [CGFloat] = [15.0, 20.0, 28.0]
    private static let presetMosaicIntensities: [CGFloat] = [9.0, 14.0, 22.0]

    private var effectiveStrokeWidth: CGFloat {
        customStrokeWidth ?? Self.presetStrokeWidths[max(0, min(2, strokePresetIndex))]
    }
    private var effectiveFontSize: CGFloat {
        customFontSize ?? Self.presetFontSizes[max(0, min(2, strokePresetIndex))]
    }
    private var effectiveMosaicIntensity: CGFloat {
        customMosaicIntensity ?? Self.presetMosaicIntensities[max(0, min(2, strokePresetIndex))]
    }

    var isActive: Bool { !sessions.isEmpty || isCapturing }

    init(callbacks: Callbacks) {
        self.callbacks = callbacks
        super.init()
    }

    func startCapture(autoDetectElements: Bool = true) {
        guard !isActive else { return }
        self.autoDetectElements = autoDetectElements

        // Verify Screen Recording permission cleanly before calling ScreenCaptureKit
        if !CGPreflightScreenCaptureAccess() {
            CGRequestScreenCaptureAccess()
            callbacks.onToast("需要「屏幕录制」权限才能截屏；请在系统设置勾选 Siling 后重试", 3.6)
            return
        }

        isCapturing = true
        let (_, sourceCtx) = SourceDetector.captureFrontmost()
        frontmostOrigin = CapturedImageOrigin(source: sourceCtx)
        let mouseGlobal = NSEvent.mouseLocation
        let allScreens = NSScreen.screens
        guard !allScreens.isEmpty else {
            isCapturing = false
            return
        }

        let primary = allScreens.first(where: { $0.frame.origin == .zero }) ?? allScreens[0]
        primaryScreenHeight = primary.frame.height

        // Capture visible window z-stack immediately (< 1ms) before showing any overlay window
        let screenFrames = allScreens.map(\.frame)
        zOrderedWindows = Self.snapshotVisibleWindows(primaryHeight: primaryScreenHeight, screenFrames: screenFrames)

        // Pre-warm Electron / Chrome / WebKit accessibility trees asynchronously for top visible apps
        if autoDetectElements && AXIsProcessTrusted() {
            let topPIDs = Array(Set(zOrderedWindows.prefix(6).map(\.ownerPID).filter { $0 > 0 }))
            axQueue.async {
                for pid in topPIDs {
                    Self.enableEnhancedAccessibilityIfNeeded(for: pid)
                }
            }
        }

        let allSpecs: [DisplaySpec] = allScreens.map {
            DisplaySpec(displayID: Self.displayID(for: $0), frame: $0.frame, backingScale: max(1.0, $0.backingScaleFactor))
        }
        let activeScreen = allScreens.first(where: { $0.frame.contains(mouseGlobal) }) ?? primary
        let activeId = Self.displayID(for: activeScreen)
        let activeSpec = allSpecs.first(where: { $0.displayID == activeId }) ?? allSpecs[0]
        let secondarySpecs = allSpecs.filter { $0.displayID != activeId }
        activeDisplayID = activeId

        Task { [weak self] in
            guard let self else { return }
            do {
                let shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                let scById = Dictionary(uniqueKeysWithValues: shareable.displays.map { ($0.displayID, $0) })

                // 1. Capture the cursor's active display FIRST for minimal time-to-freeze (~20-35ms)
                if let primarySC = scById[activeId],
                   let primaryImg = try await Self.captureDisplay(primarySC, spec: activeSpec) {
                    await MainActor.run {
                        guard self.isCapturing else { return }
                        self.mountOverlay(spec: activeSpec, cgImage: primaryImg, makeKey: true)
                        self.triggerInitialHoverAtCursor()
                    }
                    self.runVisionRectanglesAsync(cgImage: primaryImg, displayID: activeId, displayFrame: activeSpec.frame)
                } else {
                    await MainActor.run {
                        self.isCapturing = false
                        self.callbacks.onToast("未能获取当前屏幕画面，请检查「屏幕录制」权限", 3.0)
                    }
                    return
                }

                // 2. Capture any secondary displays concurrently without blocking the active display
                if !secondarySpecs.isEmpty {
                    await withTaskGroup(of: (DisplaySpec, CGImage?).self) { group in
                        for spec in secondarySpecs {
                            guard let scDisp = scById[spec.displayID] else { continue }
                            group.addTask {
                                let img = try? await Self.captureDisplay(scDisp, spec: spec)
                                return (spec, img)
                            }
                        }
                        for await (spec, img) in group {
                            guard let img else { continue }
                            await MainActor.run {
                                guard self.isCapturing || !self.sessions.isEmpty else { return }
                                self.mountOverlay(spec: spec, cgImage: img, makeKey: false)
                            }
                            self.runVisionRectanglesAsync(cgImage: img, displayID: spec.displayID, displayFrame: spec.frame)
                        }
                    }
                }

                await MainActor.run {
                    self.isCapturing = false
                }
            } catch {
                await MainActor.run {
                    self.isCapturing = false
                    self.teardownAll()
                    self.callbacks.onToast("截屏启动失败：\(error.localizedDescription)", 3.0)
                }
            }
        }
    }

    func cancelCapture() {
        isCapturing = false
        teardownAll()
        callbacks.onCancel()
    }

    /// Invoked when global `F3` is pressed while the screenshot overlay is active:
    /// immediately commits any inline text, composites annotations, and pins the current selection!
    @discardableResult
    func triggerPinFromHotKey() -> Bool {
        guard !sessions.isEmpty,
              let session = sessions[activeDisplayID],
              let rect = session.canvas.activeRectLocal,
              rect.width >= 4,
              rect.height >= 4 else {
            return false
        }
        finishWith(.pin)
        return true
    }

    // MARK: - ScreenCaptureKit Display Snapshot

    private static func captureDisplay(_ display: SCDisplay, spec: DisplaySpec) async throws -> CGImage? {
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        let scale = max(1.0, spec.backingScale)
        config.width = max(1, Int(round(spec.frame.width * scale)))
        config.height = max(1, Int(round(spec.frame.height * scale)))
        config.showsCursor = false
        config.scalesToFit = true
        config.pixelFormat = kCVPixelFormatType_32BGRA
        return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    }

    // MARK: - Overlay Mounting & Event Wiring

    private func mountOverlay(spec: DisplaySpec, cgImage: CGImage, makeKey: Bool) {
        let displayID = spec.displayID
        let panel = ScreenshotOverlayPanel(
            contentRect: spec.frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.level = .screenSaver
        panel.isOpaque = true
        panel.backgroundColor = .black
        panel.hasShadow = false
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.acceptsMouseMovedEvents = true
        panel.setFrame(spec.frame, display: true)

        let canvas = ScreenshotCanvasView(
            cgImage: cgImage,
            displayFrame: spec.frame,
            backingScale: spec.backingScale
        )
        canvas.annotationStore = annotationStore
        panel.contentView = canvas

        canvas.onMouseMoved = { [weak self] local in
            self?.handleMouseMoved(local: local, displayID: displayID)
        }
        canvas.onMouseDown = { [weak self] event, local in
            self?.handleMouseDown(event: event, local: local, displayID: displayID)
        }
        canvas.onMouseDragged = { [weak self] event, local in
            self?.handleMouseDragged(event: event, local: local, displayID: displayID)
        }
        canvas.onMouseUp = { [weak self] event, local in
            self?.handleMouseUp(event: event, local: local, displayID: displayID)
        }
        canvas.onRightMouseDown = { [weak self] _ in
            self?.handleRightClick()
        }
        canvas.onScrollWheel = { [weak self] event in
            self?.handleScrollWheel(event)
        }
        panel.onKeyEvent = { [weak self] event in
            self?.handleKeyDown(event) ?? false
        }

        sessions[displayID] = DisplaySession(
            spec: spec,
            cgImage: cgImage,
            panel: panel,
            canvas: canvas,
            edgeBoxes: [],
            visionBoxes: []
        )

        if makeKey {
            canvas.preferredCursor = .crosshair
            panel.makeKeyAndOrderFront(nil)
            panel.invalidateCursorRects(for: canvas)
            NSCursor.crosshair.set()
        } else {
            panel.orderFrontRegardless()
        }
    }

    private func triggerInitialHoverAtCursor() {
        let mouse = NSEvent.mouseLocation
        guard let session = sessions[activeDisplayID] else { return }
        let local = NSPoint(x: mouse.x - session.spec.frame.minX, y: mouse.y - session.spec.frame.minY)
        session.canvas.cursorLocal = local
        handleMouseMoved(local: local, displayID: activeDisplayID)
    }

    // MARK: - Pointer & Selection State Machine

    private func handleMouseMoved(local: NSPoint, displayID: CGDirectDisplayID) {
        guard let session = sessions[displayID] else { return }
        let globalPt = NSPoint(x: session.spec.frame.minX + local.x, y: session.spec.frame.minY + local.y)

        if case .selected = phase {
            if displayID == activeDisplayID {
                updateCursorForSelection(at: local, in: session)
            }
            return
        }

        guard case .hovering = phase else { return }

        if activeDisplayID != displayID {
            clearInactiveDisplayVisuals(except: displayID)
            activeDisplayID = displayID
            session.panel.makeKeyAndOrderFront(nil)
        }
        session.canvas.preferredCursor = .crosshair
        NSCursor.crosshair.set()
        lastHoverGlobalPoint = globalPt

        // Immediate 0ms snap using cached windows + pixel-edge boxes + Vision contours + cached AX boxes
        // (NEVER wipe AX candidates before the async query finishes — eliminates hover strobing/flickering!)
        let topWin = SnapBoxResolver.topmostWindow(at: globalPt, in: zOrderedWindows)
        let pooledAx = cachedAxCandidates(at: globalPt, windowNumber: topWin?.windowNumber ?? 0)
        updateHoverHierarchy(at: globalPt, displayID: displayID, axCandidates: pooledAx)

        // Asynchronous non-blocking AX sub-element query (coalesced, throttled by 5pt motion)
        if autoDetectElements && AXIsProcessTrusted() &&
            hypot(globalPt.x - lastAxQueryPoint.x, globalPt.y - lastAxQueryPoint.y) >= 5.0 {
            lastAxQueryPoint = globalPt
            axGeneration &+= 1
            let gen = axGeneration
            let primaryH = primaryScreenHeight
            axQueue.async { [weak self] in
                guard let self else { return }
                let candidates = Self.queryAXElementHierarchy(
                    atAppKitPoint: globalPt,
                    targetWindow: topWin,
                    primaryHeight: primaryH
                )
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.axGeneration == gen, case .hovering = self.phase else { return }
                    self.lastAxCandidates = candidates
                    if let winNum = topWin?.windowNumber, winNum != 0, !candidates.isEmpty {
                        self.mergeAxCandidatesIntoCache(candidates, windowNumber: winNum)
                    }
                    let merged = self.cachedAxCandidates(
                        at: self.lastHoverGlobalPoint,
                        windowNumber: topWin?.windowNumber ?? 0
                    )
                    self.updateHoverHierarchy(
                        at: self.lastHoverGlobalPoint,
                        displayID: displayID,
                        axCandidates: merged
                    )
                }
            }
        }
    }

    private func mergeAxCandidatesIntoCache(_ candidates: [SnapBoxCandidate], windowNumber: Int) {
        var existing = axBoxPoolByWindow[windowNumber] ?? []
        for item in candidates {
            if !existing.contains(where: { SnapBoxResolver.nearlyEqual($0.rect, item.rect, tolerance: 3.0) }) {
                existing.append(item)
            }
        }
        if existing.count > 160 {
            existing.removeFirst(existing.count - 160)
        }
        axBoxPoolByWindow[windowNumber] = existing
    }

    private func cachedAxCandidates(at globalPt: NSPoint, windowNumber: Int) -> [SnapBoxCandidate] {
        var result: [SnapBoxCandidate] = []
        for item in lastAxCandidates where item.rect.contains(globalPt) {
            result.append(item)
        }
        if windowNumber != 0, let cached = axBoxPoolByWindow[windowNumber] {
            for item in cached where item.rect.contains(globalPt) {
                result.append(item)
            }
        }
        return result
    }

    private func updateHoverHierarchy(at globalPt: NSPoint, displayID: CGDirectDisplayID, axCandidates: [SnapBoxCandidate]) {
        guard let session = sessions[displayID] else { return }
        let topWin = SnapBoxResolver.topmostWindow(at: globalPt, in: zOrderedWindows)
        let hierarchy = SnapBoxResolver.buildHierarchy(
            at: globalPt,
            displayFrame: session.spec.frame,
            windowCandidate: topWin,
            axCandidates: axCandidates,
            visionCandidates: session.visionBoxes,
            edgeCandidates: session.edgeBoxes
        )
        currentHierarchy = hierarchy

        // Reset manual Tab/scroll depth override once the pointer leaves the chosen box or window
        let winNum = topWin?.windowNumber ?? 0
        if winNum != lastPickedWindowNumber {
            userLockedDepth = false
            lastPickedWindowNumber = winNum
        } else if userLockedDepth, let prevRect = lastPickedRect, !prevRect.contains(globalPt) {
            userLockedDepth = false
        }

        if userLockedDepth {
            if preferredDepthIndex >= hierarchy.count {
                preferredDepthIndex = max(0, hierarchy.count - 1)
            }
        } else {
            preferredDepthIndex = SnapBoxResolver.defaultDepthIndex(in: hierarchy)
        }

        guard let picked = hierarchy[safe: preferredDepthIndex] else { return }
        lastPickedRect = picked.rect
        let localRect = NSRect(
            x: picked.rect.minX - session.spec.frame.minX,
            y: picked.rect.minY - session.spec.frame.minY,
            width: picked.rect.width,
            height: picked.rect.height
        )
        session.canvas.isSelectionLocked = false
        session.canvas.activeRectLocal = localRect
        let sourceTag: String
        switch picked.source {
        case .axElement:
            sourceTag = picked.label.isEmpty ? "UI 元素" : picked.label
        case .pixelEdge:
            sourceTag = picked.label.isEmpty ? "画面区块" : picked.label
        case .visionRect:
            sourceTag = picked.label.isEmpty ? "图表/区域" : picked.label
        case .window:
            sourceTag = picked.ownerName.isEmpty ? "窗口" : picked.ownerName
        }
        if hierarchy.count > 1 {
            session.canvas.hoverBadgeSuffix = "\(sourceTag) · Tab/滚轮切层 \(preferredDepthIndex + 1)/\(hierarchy.count)"
        } else {
            session.canvas.hoverBadgeSuffix = sourceTag
        }
    }

    private func handleMouseDown(event: NSEvent, local: NSPoint, displayID: CGDirectDisplayID) {
        guard let session = sessions[displayID] else { return }

        if case .selected = phase {
            if displayID == activeDisplayID {
                // Resize handles remain interactive even while an annotation tool is active
                if let handle = session.canvas.hitTestHandle(at: local),
                   let sel = session.canvas.activeRectLocal {
                    commitInlineTextIfNeeded()
                    hideActionBar()
                    session.canvas.showLoupe = true
                    phase = .resizingSelection(handle: handle, startMouse: local, initialRect: sel)
                    return
                }

                if activeTool.isDrawingTool {
                    if let sel = session.canvas.activeRectLocal, sel.contains(local) {
                        if activeTool == .text {
                            if activeTextView != nil {
                                commitInlineTextIfNeeded()
                                return
                            }
                            beginInlineText(at: local, in: session)
                            return
                        }
                        commitInlineTextIfNeeded()
                        if activeTool == .eraser {
                            annotationStore.beginEraserStroke()
                            if annotationStore.eraseDuringStroke(at: local, radius: 13.0) {
                                session.canvas.redrawAnnotations()
                            }
                            phase = .erasingAnnotation
                            return
                        }
                        beginDrawingDraft(tool: activeTool, anchor: local)
                        session.canvas.redrawAnnotations()
                        phase = .drawingAnnotation(tool: activeTool, anchor: local)
                        return
                    }
                    // Clicking outside while a drawing tool is active only finishes inline text (keeps annotations safe)
                    if activeTextView != nil {
                        commitInlineTextIfNeeded()
                    }
                    return
                }

                // No drawing tool active: classic Snipaste double-click copy or drag-to-move selection
                if event.clickCount == 2,
                   let sel = session.canvas.activeRectLocal,
                   sel.contains(local) {
                    finishWith(.copy)
                    return
                }
                if let sel = session.canvas.activeRectLocal, sel.contains(local) {
                    hideActionBar()
                    session.canvas.showLoupe = false
                    NSCursor.closedHand.set()
                    phase = .movingSelection(startMouse: local, initialRect: sel)
                    return
                }
            }
            // Clicking outside with no active drawing tool starts a fresh drag selection
            resetAnnotationToolAndDrafts()
            annotationStore.resetForNewSession()
            session.canvas.redrawAnnotations()
            hideActionBar()
            clearInactiveDisplayVisuals(except: displayID)
            activeDisplayID = displayID
            session.canvas.isSelectionLocked = true
            session.canvas.showLoupe = true
            session.canvas.hoverBadgeSuffix = ""
            phase = .draggingNew(anchor: local)
            return
        }

        clearInactiveDisplayVisuals(except: displayID)
        activeDisplayID = displayID
        hideActionBar()
        phase = .draggingNew(anchor: local)
    }

    private func handleMouseDragged(event: NSEvent, local: NSPoint, displayID: CGDirectDisplayID) {
        guard displayID == activeDisplayID, let session = sessions[displayID] else { return }
        let bounds = session.canvas.bounds
        let clampedLocal = NSPoint(
            x: max(0, min(bounds.width, local.x)),
            y: max(0, min(bounds.height, local.y))
        )

        switch phase {
        case .draggingNew(let anchor):
            if hypot(clampedLocal.x - anchor.x, clampedLocal.y - anchor.y) < 4 {
                return
            }
            let rect = NSRect(
                x: min(anchor.x, clampedLocal.x),
                y: min(anchor.y, clampedLocal.y),
                width: abs(clampedLocal.x - anchor.x),
                height: abs(clampedLocal.y - anchor.y)
            ).integral
            session.canvas.isSelectionLocked = true
            session.canvas.hoverBadgeSuffix = ""
            session.canvas.activeRectLocal = rect
            session.canvas.showLoupe = true

        case .movingSelection(let startMouse, let initialRect):
            let dx = clampedLocal.x - startMouse.x
            let dy = clampedLocal.y - startMouse.y
            var next = initialRect.offsetBy(dx: dx, dy: dy)
            next.origin.x = max(0, min(bounds.width - next.width, next.origin.x))
            next.origin.y = max(0, min(bounds.height - next.height, next.origin.y))
            session.canvas.activeRectLocal = next.integral

        case .resizingSelection(let handle, let startMouse, let initialRect):
            let dx = clampedLocal.x - startMouse.x
            let dy = clampedLocal.y - startMouse.y
            var minX = initialRect.minX
            var maxX = initialRect.maxX
            var minY = initialRect.minY
            var maxY = initialRect.maxY

            switch handle {
            case .topLeft: minX += dx; maxY += dy
            case .top: maxY += dy
            case .topRight: maxX += dx; maxY += dy
            case .right: maxX += dx
            case .bottomRight: maxX += dx; minY += dy
            case .bottom: minY += dy
            case .bottomLeft: minX += dx; minY += dy
            case .left: minX += dx
            }

            let nx = max(0, min(minX, maxX))
            let ny = max(0, min(minY, maxY))
            let nw = min(bounds.width - nx, max(8, abs(maxX - minX)))
            let nh = min(bounds.height - ny, max(8, abs(maxY - minY)))
            session.canvas.activeRectLocal = NSRect(x: nx, y: ny, width: nw, height: nh).integral

        case .drawingAnnotation(let tool, let anchor):
            let pt = clampToSelection(clampedLocal, in: session)
            let shiftHeld = event.modifierFlags.contains(.shift)
            updateDrawingDraft(tool: tool, anchor: anchor, current: pt, shiftHeld: shiftHeld)
            session.canvas.redrawAnnotations()

        case .erasingAnnotation:
            let pt = clampToSelection(clampedLocal, in: session)
            if annotationStore.eraseDuringStroke(at: pt, radius: 13.0) {
                session.canvas.redrawAnnotations()
            }

        default:
            break
        }
    }

    private func handleMouseUp(event: NSEvent, local: NSPoint, displayID: CGDirectDisplayID) {
        guard displayID == activeDisplayID, let session = sessions[displayID] else { return }

        switch phase {
        case .draggingNew(let anchor):
            let dist = hypot(local.x - anchor.x, local.y - anchor.y)
            if dist < 4 {
                // Single click locks the auto-detected snap box!
                if let snapRect = session.canvas.activeRectLocal, snapRect.width >= 8, snapRect.height >= 8 {
                    lockSelection(snapRect, in: session)
                } else {
                    phase = .hovering
                }
            } else if let rect = session.canvas.activeRectLocal, rect.width >= 8, rect.height >= 8 {
                lockSelection(rect, in: session)
            } else {
                phase = .hovering
            }

        case .movingSelection, .resizingSelection:
            if let rect = session.canvas.activeRectLocal, rect.width >= 8, rect.height >= 8 {
                lockSelection(rect, in: session)
            } else {
                phase = .hovering
            }

        case .drawingAnnotation:
            annotationStore.commitActiveDraft()
            phase = .selected
            session.canvas.redrawAnnotations()
            refreshUndoRedoButtons()

        case .erasingAnnotation:
            annotationStore.endEraserStroke()
            phase = .selected
            session.canvas.redrawAnnotations()
            refreshUndoRedoButtons()

        default:
            break
        }
    }

    private func lockSelection(_ rect: NSRect, in session: DisplaySession) {
        phase = .selected
        session.canvas.isSelectionLocked = true
        session.canvas.showLoupe = false
        session.canvas.activeRectLocal = rect.integral
        updateSelectionBadgeHint(in: session)
        updateCursorForSelection(at: session.canvas.cursorLocal, in: session)
        presentActionBar(for: rect.integral, in: session)
    }

    private func handleRightClick() {
        if activeTextView != nil {
            commitInlineTextIfNeeded()
            return
        }
        if case .drawingAnnotation = phase {
            annotationStore.cancelActiveDraft()
            phase = .selected
            sessions[activeDisplayID]?.canvas.redrawAnnotations()
            return
        }
        if case .erasingAnnotation = phase {
            annotationStore.endEraserStroke()
            phase = .selected
            refreshUndoRedoButtons()
            return
        }
        if case .selected = phase, activeTool != .none {
            selectTool(.none)
            return
        }
        switch phase {
        case .selected, .movingSelection, .resizingSelection:
            // Classic Snipaste muscle memory: right-click clears selection & annotations back to hover
            resetAnnotationToolAndDrafts()
            annotationStore.resetForNewSession()
            hideActionBar()
            phase = .hovering
            if let session = sessions[activeDisplayID] {
                session.canvas.redrawAnnotations()
                session.canvas.isSelectionLocked = false
                session.canvas.showLoupe = true
                session.canvas.hoverBadgeSuffix = ""
                handleMouseMoved(local: session.canvas.cursorLocal, displayID: activeDisplayID)
            }
        default:
            cancelCapture()
        }
    }

    private func handleScrollWheel(_ event: NSEvent) {
        let dy = event.scrollingDeltaY
        guard abs(dy) > 0.5 else { return }

        if case .selected = phase, activeTool.usesStrokeWidth {
            let step: CGFloat = dy > 0 ? 1.0 : -1.0
            switch activeTool {
            case .text:
                let next = max(12.0, min(48.0, round(effectiveFontSize + step * 2.0)))
                customFontSize = next
                strokePresetIndex = nearestPresetIndex(value: next, presets: Self.presetFontSizes)
                applyCurrentStyleToActiveTextView()
            case .mosaic, .blur:
                let next = max(6.0, min(32.0, round(effectiveMosaicIntensity + step * 2.0)))
                customMosaicIntensity = next
                strokePresetIndex = nearestPresetIndex(value: next, presets: Self.presetMosaicIntensities)
            default:
                let next = max(1.5, min(14.0, round((effectiveStrokeWidth + step * 0.5) * 2.0) / 2.0))
                customStrokeWidth = next
                strokePresetIndex = nearestPresetIndex(value: next, presets: Self.presetStrokeWidths)
            }
            if let session = sessions[activeDisplayID], let rect = session.canvas.activeRectLocal {
                updateSelectionBadgeHint(in: session)
                presentActionBar(for: rect, in: session)
            }
            return
        }

        guard case .hovering = phase, currentHierarchy.count > 1 else { return }
        let delta = dy > 0 ? 1 : -1
        userLockedDepth = true
        preferredDepthIndex = SnapBoxResolver.cycledDepthIndex(
            current: preferredDepthIndex,
            delta: delta,
            count: currentHierarchy.count
        )
        let topWin = SnapBoxResolver.topmostWindow(at: lastHoverGlobalPoint, in: zOrderedWindows)
        let pooled = cachedAxCandidates(at: lastHoverGlobalPoint, windowNumber: topWin?.windowNumber ?? 0)
        updateHoverHierarchy(at: lastHoverGlobalPoint, displayID: activeDisplayID, axCandidates: pooled)
    }

    private func handleKeyDown(_ event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let keyCode = event.keyCode
        let chars = (event.charactersIgnoringModifiers ?? "").lowercased()

        // F3 directly pins the active selection (works in hover or selection/annotation edit mode!)
        if keyCode == 99 {
            return triggerPinFromHotKey()
        }

        // Esc cascade: commit text -> exit active tool -> cancel capture
        if keyCode == 53 {
            if activeTextView != nil {
                commitInlineTextIfNeeded()
                return true
            }
            if case .selected = phase, activeTool != .none {
                selectTool(.none)
                return true
            }
            cancelCapture()
            return true
        }

        // Undo / Redo (⌘Z / ⇧⌘Z / ⌘Y) when locked
        if case .selected = phase {
            if chars == "z" && mods == .command {
                actionUndo()
                return true
            }
            if (chars == "z" && mods == [.command, .shift]) || (chars == "y" && mods == .command) {
                actionRedo()
                return true
            }

            // Tool number shortcuts 1..7 (matching toolbar left-to-right order)
            if mods.isEmpty {
                switch chars {
                case "1": actionToolShape(); return true
                case "2": actionToolArrow(); return true
                case "3": actionToolPen(); return true
                case "4": actionToolHighlighter(); return true
                case "5": actionToolMosaic(); return true
                case "6": actionToolText(); return true
                case "7": actionToolEraser(); return true
                default: break
                }
            }
        }

        // Tab cycles auto-detected box hierarchy while hovering
        if keyCode == 48, case .hovering = phase, currentHierarchy.count > 1 {
            let delta = mods.contains(.shift) ? -1 : 1
            userLockedDepth = true
            preferredDepthIndex = SnapBoxResolver.cycledDepthIndex(
                current: preferredDepthIndex,
                delta: delta,
                count: currentHierarchy.count
            )
            let topWin = SnapBoxResolver.topmostWindow(at: lastHoverGlobalPoint, in: zOrderedWindows)
            let pooled = cachedAxCandidates(at: lastHoverGlobalPoint, windowNumber: topWin?.windowNumber ?? 0)
            updateHoverHierarchy(at: lastHoverGlobalPoint, displayID: activeDisplayID, axCandidates: pooled)
            return true
        }

        // 'c' without modifiers while hovering copies pixel HEX color under cursor
        if chars == "c" && mods.isEmpty,
           case .hovering = phase,
           let session = sessions[activeDisplayID],
           !session.canvas.currentHexColor.isEmpty {
            let hex = session.canvas.currentHexColor
            teardownAll()
            callbacks.onFinish(.copiedColorHex(hex))
            return true
        }

        // Arrow keys nudge locked selection by 1pt (or 10pt with Shift) when no drawing tool is active
        if case .selected = phase,
           activeTool == .none,
           let session = sessions[activeDisplayID],
           var rect = session.canvas.activeRectLocal {
            let step: CGFloat = mods.contains(.shift) ? 10 : 1
            var moved = true
            switch keyCode {
            case 123: rect.origin.x = max(0, rect.origin.x - step) // Left
            case 124: rect.origin.x = min(session.canvas.bounds.width - rect.width, rect.origin.x + step) // Right
            case 125: rect.origin.y = max(0, rect.origin.y - step) // Down
            case 126: rect.origin.y = min(session.canvas.bounds.height - rect.height, rect.origin.y + step) // Up
            default: moved = false
            }
            if moved {
                session.canvas.activeRectLocal = rect.integral
                presentActionBar(for: rect.integral, in: session)
                return true
            }
        }

        // Shortcuts that work whenever a rect is highlighted or locked
        if keyCode == 36 || keyCode == 76 { // Return / Enter -> Ask Quick Chat
            finishWith(.askQuickChat)
            return true
        }
        if (chars == "p" && mods.isEmpty) || (chars == "t" && (mods.isEmpty || mods == .command || mods == .control)) {
            finishWith(.pin)
            return true
        }
        if chars == "s" && mods.isEmpty {
            finishWith(.sendToClip)
            return true
        }
        if chars == "c" && mods == .command {
            finishWith(.copy)
            return true
        }
        if chars == "s" && mods == .command {
            finishWith(.save)
            return true
        }

        return false
    }

    // MARK: - Annotation Drawing, Inline Text & Style Helpers

    private func clampToSelection(_ point: NSPoint, in session: DisplaySession) -> NSPoint {
        guard let sel = session.canvas.activeRectLocal else { return point }
        return NSPoint(
            x: max(sel.minX, min(sel.maxX, point.x)),
            y: max(sel.minY, min(sel.maxY, point.y))
        )
    }

    private func beginDrawingDraft(tool: AnnotationToolKind, anchor: NSPoint) {
        let color = selectedColor
        let width = effectiveStrokeWidth
        let geom: AnnotationGeometry
        switch tool {
        case .rectangle:
            geom = .rectangle(rect: CGRect(origin: anchor, size: .zero), filled: shapeFilled)
        case .ellipse:
            geom = .ellipse(rect: CGRect(origin: anchor, size: .zero), filled: shapeFilled)
        case .arrow:
            geom = .arrow(start: anchor, end: anchor)
        case .line:
            geom = .line(start: anchor, end: anchor)
        case .pen:
            geom = .freehand(points: [anchor], isHighlighter: false)
        case .highlighter:
            geom = .freehand(points: [anchor], isHighlighter: true)
        case .mosaic:
            geom = .mosaic(rect: CGRect(origin: anchor, size: .zero), style: .pixelate, intensity: effectiveMosaicIntensity)
        case .blur:
            geom = .mosaic(rect: CGRect(origin: anchor, size: .zero), style: .blur, intensity: effectiveMosaicIntensity)
        default:
            return
        }
        annotationStore.activeDraft = AnnotationItem(geometry: geom, color: color, lineWidth: width)
    }

    private func updateDrawingDraft(tool: AnnotationToolKind, anchor: NSPoint, current: NSPoint, shiftHeld: Bool) {
        guard var draft = annotationStore.activeDraft else { return }
        switch tool {
        case .rectangle:
            let r = ScreenshotAnnotationRenderer.constrainedRect(from: anchor, to: current, keepSquare: shiftHeld)
            draft.geometry = .rectangle(rect: r, filled: shapeFilled)
        case .ellipse:
            let r = ScreenshotAnnotationRenderer.constrainedRect(from: anchor, to: current, keepSquare: shiftHeld)
            draft.geometry = .ellipse(rect: r, filled: shapeFilled)
        case .arrow:
            let end = ScreenshotAnnotationRenderer.constrainedEndpoint(from: anchor, to: current, snapAngle: shiftHeld)
            draft.geometry = .arrow(start: anchor, end: end)
        case .line:
            let end = ScreenshotAnnotationRenderer.constrainedEndpoint(from: anchor, to: current, snapAngle: shiftHeld)
            draft.geometry = .line(start: anchor, end: end)
        case .pen, .highlighter:
            if case .freehand(var pts, let isHi) = draft.geometry {
                if let last = pts.last, hypot(current.x - last.x, current.y - last.y) >= 1.8 {
                    pts.append(current)
                    draft.geometry = .freehand(points: pts, isHighlighter: isHi)
                }
            }
        case .mosaic, .blur:
            let r = ScreenshotAnnotationRenderer.constrainedRect(from: anchor, to: current, keepSquare: shiftHeld)
            draft.geometry = .mosaic(
                rect: r,
                style: tool == .blur ? .blur : .pixelate,
                intensity: effectiveMosaicIntensity
            )
        default:
            break
        }
        annotationStore.activeDraft = draft
    }

    private func beginInlineText(at local: NSPoint, in session: DisplaySession) {
        commitInlineTextIfNeeded()
        guard let sel = session.canvas.activeRectLocal else { return }

        let fontSize = effectiveFontSize
        let originX = max(sel.minX + 4, min(local.x, sel.maxX - 48))
        let originY = max(sel.minY + fontSize + 10, min(local.y + fontSize * 0.55, sel.maxY - 4))
        activeTextOrigin = CGPoint(x: round(originX), y: round(originY))

        let container = NSView(frame: NSRect(x: activeTextOrigin.x - 4, y: activeTextOrigin.y - fontSize - 10, width: 92, height: fontSize + 14))
        container.wantsLayer = true
        container.layer?.cornerRadius = 5
        container.layer?.borderWidth = 1.25
        container.layer?.borderColor = selectedColor.withAlpha(0.88).cgColor
        container.layer?.backgroundColor = (selectedColor.isLight
            ? NSColor.black.withAlphaComponent(0.36)
            : NSColor.white.withAlphaComponent(0.18)).cgColor
        container.layer?.zPosition = 60

        let tv = InlineAnnotationTextView(frame: container.bounds)
        tv.drawsBackground = false
        tv.isRichText = false
        tv.allowsUndo = true
        tv.isAutomaticQuoteSubstitutionEnabled = false
        tv.isAutomaticDashSubstitutionEnabled = false
        tv.isAutomaticTextReplacementEnabled = false
        tv.font = NSFont.systemFont(ofSize: fontSize, weight: .semibold)
        tv.textColor = selectedColor.nsColor
        tv.insertionPointColor = selectedColor.nsColor
        tv.textContainerInset = NSSize(width: 4, height: 3)
        tv.textContainer?.lineFragmentPadding = 0
        tv.isVerticallyResizable = false
        tv.isHorizontallyResizable = false

        tv.onCommit = { [weak self] in
            self?.commitInlineTextIfNeeded()
        }
        tv.onContentChanged = { [weak self] in
            guard let self, let sess = self.sessions[self.activeDisplayID] else { return }
            self.relayoutInlineTextContainer(in: sess)
        }

        container.addSubview(tv)
        session.canvas.addSubview(container)
        activeTextBoxContainer = container
        activeTextView = tv

        relayoutInlineTextContainer(in: session)
        session.panel.makeFirstResponder(tv)
    }

    private func relayoutInlineTextContainer(in session: DisplaySession) {
        guard let container = activeTextBoxContainer,
              let tv = activeTextView else { return }
        let sel = session.canvas.activeRectLocal ?? session.canvas.bounds
        let fontSize = effectiveFontSize
        let font = NSFont.systemFont(ofSize: fontSize, weight: .semibold)
        let text = tv.string.isEmpty ? " " : tv.string
        let maxAvailW = max(90.0, sel.maxX - activeTextOrigin.x - 6)
        let measured = (text as NSString).boundingRect(
            with: NSSize(width: maxAvailW, height: max(80.0, sel.height)),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: font]
        ).size

        let boxW = max(72.0, min(maxAvailW, ceil(measured.width) + 18))
        let boxH = max(ceil(fontSize * 1.35), ceil(measured.height) + 4)

        let frameW = boxW + 8
        let frameH = boxH + 6
        let originX = max(4, min(activeTextOrigin.x - 4, session.canvas.bounds.width - frameW - 4))
        let originY = max(4, activeTextOrigin.y - boxH - 3)
        container.frame = NSRect(x: round(originX), y: round(originY), width: ceil(frameW), height: ceil(frameH))
        tv.frame = container.bounds
        tv.textContainer?.containerSize = NSSize(width: boxW, height: max(boxH + 40, 200))
    }

    private func applyCurrentStyleToActiveTextView() {
        guard let tv = activeTextView, let container = activeTextBoxContainer else { return }
        let font = NSFont.systemFont(ofSize: effectiveFontSize, weight: .semibold)
        tv.font = font
        tv.textColor = selectedColor.nsColor
        tv.insertionPointColor = selectedColor.nsColor
        tv.typingAttributes = [
            .font: font,
            .foregroundColor: selectedColor.nsColor,
        ]
        container.layer?.borderColor = selectedColor.withAlpha(0.88).cgColor
        container.layer?.backgroundColor = (selectedColor.isLight
            ? NSColor.black.withAlphaComponent(0.36)
            : NSColor.white.withAlphaComponent(0.18)).cgColor
        if let session = sessions[activeDisplayID] {
            relayoutInlineTextContainer(in: session)
        }
    }

    private func commitInlineTextIfNeeded() {
        guard let tv = activeTextView else { return }
        let text = tv.string.trimmingCharacters(in: .whitespacesAndNewlines)
        let origin = activeTextOrigin
        let fontSize = effectiveFontSize
        let color = selectedColor

        activeTextBoxContainer?.removeFromSuperview()
        activeTextBoxContainer = nil
        activeTextView = nil

        if let session = sessions[activeDisplayID] {
            session.panel.makeFirstResponder(session.canvas)
            if !text.isEmpty {
                let item = AnnotationItem(
                    geometry: .text(origin: origin, text: text, fontSize: fontSize),
                    color: color,
                    lineWidth: effectiveStrokeWidth
                )
                annotationStore.commit(item)
                session.canvas.redrawAnnotations()
                refreshUndoRedoButtons()
            }
        }
    }

    private func resetAnnotationToolAndDrafts() {
        activeTextBoxContainer?.removeFromSuperview()
        activeTextBoxContainer = nil
        activeTextView = nil
        annotationStore.cancelActiveDraft()
        activeTool = .none
    }

    private func nearestPresetIndex(value: CGFloat, presets: [CGFloat]) -> Int {
        var bestIdx = 0
        var bestDiff = CGFloat.greatestFiniteMagnitude
        for (i, p) in presets.enumerated() {
            let d = abs(value - p)
            if d < bestDiff {
                bestDiff = d
                bestIdx = i
            }
        }
        return bestIdx
    }

    private func updateCursorForSelection(at local: NSPoint, in session: DisplaySession) {
        let target: NSCursor
        if actionBar?.frame.contains(local) == true || styleBar?.frame.contains(local) == true {
            target = .arrow
        } else if activeTextBoxContainer?.frame.contains(local) == true {
            target = .iBeam
        } else if let handle = session.canvas.hitTestHandle(at: local) {
            target = handle.cursor
        } else if let sel = session.canvas.activeRectLocal, sel.contains(local) {
            switch activeTool {
            case .none:
                target = .openHand
            case .text:
                target = .iBeam
            case .eraser:
                target = .pointingHand
            default:
                target = .crosshair
            }
        } else {
            target = .crosshair
        }
        session.canvas.preferredCursor = target
        target.set()
    }

    private func updateSelectionBadgeHint(in session: DisplaySession) {
        switch activeTool {
        case .none:
            session.canvas.hoverBadgeSuffix = "1-7 标注 · F3 贴图 · ↩ 问AI · ⌘C 复制"
        case .rectangle:
            session.canvas.hoverBadgeSuffix = "矩形\(shapeFilled ? "(填充)" : "") · Shift 正方形 · 滚轮调粗细"
        case .ellipse:
            session.canvas.hoverBadgeSuffix = "椭圆\(shapeFilled ? "(填充)" : "") · Shift 正圆 · 滚轮调粗细"
        case .arrow:
            session.canvas.hoverBadgeSuffix = "箭头 · Shift 45° · 滚轮调粗细"
        case .line:
            session.canvas.hoverBadgeSuffix = "直线 · Shift 45° · 滚轮调粗细"
        case .pen:
            session.canvas.hoverBadgeSuffix = "画笔 \(String(format: "%.0f", effectiveStrokeWidth))px · 滚轮调粗细"
        case .highlighter:
            session.canvas.hoverBadgeSuffix = "荧光笔 · 滚轮调粗细"
        case .mosaic:
            session.canvas.hoverBadgeSuffix = "马赛克 \(Int(effectiveMosaicIntensity))px · 滚轮调粒度"
        case .blur:
            session.canvas.hoverBadgeSuffix = "高斯模糊 · 滚轮调强度"
        case .text:
            session.canvas.hoverBadgeSuffix = "文字 \(Int(effectiveFontSize))pt · 点击输入 · ↩ 确认"
        case .eraser:
            session.canvas.hoverBadgeSuffix = "橡皮擦 · 点击或涂抹擦除 · ⌘Z 撤销"
        }
    }

    private func selectTool(_ tool: AnnotationToolKind) {
        commitInlineTextIfNeeded()
        activeTool = tool
        switch tool {
        case .rectangle, .ellipse: lastShapeTool = tool
        case .arrow, .line: lastArrowTool = tool
        case .mosaic, .blur: lastMosaicTool = tool
        default: break
        }
        if let session = sessions[activeDisplayID], let rect = session.canvas.activeRectLocal {
            updateSelectionBadgeHint(in: session)
            updateCursorForSelection(at: session.canvas.cursorLocal, in: session)
            presentActionBar(for: rect, in: session)
        }
    }

    private func refreshUndoRedoButtons() {
        undoButton?.isEnabled = annotationStore.canUndo
        undoButton?.alphaValue = annotationStore.canUndo ? 1.0 : 0.35
        redoButton?.isEnabled = annotationStore.canRedo
        redoButton?.alphaValue = annotationStore.canRedo ? 1.0 : 0.35
        clearAllButton?.isEnabled = !annotationStore.items.isEmpty
        clearAllButton?.alphaValue = annotationStore.items.isEmpty ? 0.38 : 1.0
    }

    // MARK: - Snipaste-style 2-Row Floating Toolbar + Contextual Style Bar

    private func makeFloatingBarSurface() -> NSVisualEffectView {
        let bar = NSVisualEffectView()
        bar.material = .hudWindow
        bar.blendingMode = .withinWindow
        bar.state = .active
        bar.wantsLayer = true
        bar.layer?.cornerRadius = 11
        bar.layer?.masksToBounds = true
        bar.layer?.borderWidth = 0.75
        bar.layer?.borderColor = NSColor.white.withAlphaComponent(0.22).cgColor
        bar.layer?.shadowColor = NSColor.black.cgColor
        bar.layer?.shadowOpacity = 0.38
        bar.layer?.shadowRadius = 10
        bar.layer?.shadowOffset = CGSize(width: 0, height: -3)
        bar.layer?.zPosition = 70
        return bar
    }

    private func makeBarDivider() -> NSView {
        let wrap = NSView()
        wrap.translatesAutoresizingMaskIntoConstraints = false
        let line = NSView()
        line.wantsLayer = true
        line.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.22).cgColor
        line.translatesAutoresizingMaskIntoConstraints = false
        wrap.addSubview(line)
        NSLayoutConstraint.activate([
            wrap.widthAnchor.constraint(equalToConstant: 7),
            wrap.heightAnchor.constraint(equalToConstant: 24),
            line.centerXAnchor.constraint(equalTo: wrap.centerXAnchor),
            line.centerYAnchor.constraint(equalTo: wrap.centerYAnchor),
            line.widthAnchor.constraint(equalToConstant: 1),
            line.heightAnchor.constraint(equalToConstant: 16),
        ])
        return wrap
    }

    private func presentActionBar(for rect: NSRect, in session: DisplaySession) {
        hideActionBar()

        let bar = makeFloatingBarSurface()
        let stack = NSStackView()
        stack.orientation = .horizontal
        stack.alignment = .centerY
        stack.spacing = 3
        stack.edgeInsets = NSEdgeInsets(top: 5, left: 7, bottom: 5, right: 7)
        stack.translatesAutoresizingMaskIntoConstraints = false

        // Left group: Snipaste-style annotation tools (1..7)
        let isShapeActive = activeTool == .rectangle || activeTool == .ellipse
        let isArrowActive = activeTool == .arrow || activeTool == .line
        let isMosaicActive = activeTool == .mosaic || activeTool == .blur

        stack.addArrangedSubview(makeToolIconButton(
            symbol: "square.on.circle",
            tooltip: "矩形 / 椭圆 [1]",
            selected: isShapeActive,
            action: #selector(actionToolShape)
        ))
        stack.addArrangedSubview(makeToolIconButton(
            symbol: lastArrowTool == .line ? "line.diagonal" : "arrow.up.right",
            tooltip: "箭头 / 直线 [2]",
            selected: isArrowActive,
            action: #selector(actionToolArrow)
        ))
        stack.addArrangedSubview(makeToolIconButton(
            symbol: "pencil",
            tooltip: "画笔 [3]",
            selected: activeTool == .pen,
            action: #selector(actionToolPen)
        ))
        stack.addArrangedSubview(makeToolIconButton(
            symbol: "highlighter",
            tooltip: "荧光笔 [4]",
            selected: activeTool == .highlighter,
            action: #selector(actionToolHighlighter)
        ))
        stack.addArrangedSubview(makeToolIconButton(
            symbol: "checkerboard.rectangle",
            tooltip: "马赛克 / 模糊 [5]",
            selected: isMosaicActive,
            action: #selector(actionToolMosaic)
        ))
        stack.addArrangedSubview(makeTextToolButton(
            tooltip: "文字标注 [6]",
            selected: activeTool == .text,
            action: #selector(actionToolText)
        ))
        stack.addArrangedSubview(makeToolIconButton(
            symbol: "eraser",
            tooltip: "橡皮擦 [7]",
            selected: activeTool == .eraser,
            action: #selector(actionToolEraser)
        ))

        stack.addArrangedSubview(makeBarDivider())

        // Undo / Redo
        let undoBtn = makeToolIconButton(
            symbol: "arrow.uturn.backward",
            tooltip: "撤销 (⌘Z)",
            selected: false,
            action: #selector(actionUndo)
        )
        let redoBtn = makeToolIconButton(
            symbol: "arrow.uturn.forward",
            tooltip: "重做 (⇧⌘Z)",
            selected: false,
            action: #selector(actionRedo)
        )
        undoButton = undoBtn
        redoButton = redoBtn
        stack.addArrangedSubview(undoBtn)
        stack.addArrangedSubview(redoBtn)

        stack.addArrangedSubview(makeBarDivider())

        // Right group: Siling workflow outputs + Save / Copy / Cancel
        stack.addArrangedSubview(makeActionButton(
            title: "问随心聊",
            symbol: "sparkles",
            tooltip: "带图打开随心聊 (↩)",
            accent: true,
            action: #selector(actionAskQuickChat)
        ))
        stack.addArrangedSubview(makeActionButton(
            title: "贴图",
            symbol: "pin.fill",
            tooltip: "贴图置顶在屏幕最前 (F3 / P)",
            accent: false,
            action: #selector(actionPin)
        ))
        stack.addArrangedSubview(makeActionButton(
            title: "剪藏",
            symbol: "tray.and.arrow.down",
            tooltip: "收入随手剪藏 (S)",
            accent: false,
            action: #selector(actionSendToClip)
        ))
        stack.addArrangedSubview(makeToolIconButton(
            symbol: "square.and.arrow.down",
            tooltip: "保存为 PNG (⌘S)",
            selected: false,
            action: #selector(actionSave)
        ))
        stack.addArrangedSubview(makeToolIconButton(
            symbol: "checkmark",
            tooltip: "完成并复制到剪贴板 (⌘C)",
            selected: false,
            tintColor: NSColor(srgbRed: 0.35, green: 0.92, blue: 0.56, alpha: 1.0),
            action: #selector(actionCopy)
        ))
        stack.addArrangedSubview(makeToolIconButton(
            symbol: "xmark",
            tooltip: "取消截屏 (Esc)",
            selected: false,
            action: #selector(actionCancel)
        ))

        bar.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: bar.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: bar.trailingAnchor),
            stack.topAnchor.constraint(equalTo: bar.topAnchor),
            stack.bottomAnchor.constraint(equalTo: bar.bottomAnchor),
        ])

        bar.layoutSubtreeIfNeeded()
        let barSize = bar.fittingSize
        let bounds = session.canvas.bounds
        let gap: CGFloat = 8
        var x = rect.maxX - barSize.width
        x = max(8, min(x, bounds.width - barSize.width - 8))

        let hasStyleBar = activeTool.isDrawingTool
        let styleReserve: CGFloat = hasStyleBar ? 42 : 0
        var placedAbove = false
        var y = rect.minY - barSize.height - gap
        if y - styleReserve < 8 {
            let aboveY = rect.maxY + gap
            if aboveY + barSize.height + styleReserve <= bounds.height - 8 {
                y = aboveY
                placedAbove = true
            } else if rect.minY - barSize.height - gap >= 8 {
                y = rect.minY - barSize.height - gap
            } else {
                y = max(8 + styleReserve, rect.minY + 8)
            }
        }
        bar.frame = NSRect(x: round(x), y: round(y), width: ceil(barSize.width), height: ceil(barSize.height))
        session.canvas.addSubview(bar)
        actionBar = bar

        if hasStyleBar {
            presentStyleBar(anchoredTo: bar.frame, placedAboveSelection: placedAbove, in: session)
        }
        refreshUndoRedoButtons()
    }

    private func presentStyleBar(anchoredTo mainBarFrame: NSRect, placedAboveSelection: Bool, in session: DisplaySession) {
        let bar = makeFloatingBarSurface()
        bar.layer?.cornerRadius = 10

        let stack = NSStackView()
        stack.orientation = .horizontal
        stack.alignment = .centerY
        stack.spacing = 4
        stack.edgeInsets = NSEdgeInsets(top: 4, left: 8, bottom: 4, right: 8)
        stack.translatesAutoresizingMaskIntoConstraints = false

        // 1. Contextual sub-mode toggles
        switch activeTool {
        case .rectangle, .ellipse:
            stack.addArrangedSubview(makeSubOptionButton(
                title: "",
                symbol: "rectangle",
                tooltip: "矩形",
                selected: activeTool == .rectangle,
                action: #selector(actionSubRect)
            ))
            stack.addArrangedSubview(makeSubOptionButton(
                title: "",
                symbol: "oval",
                tooltip: "椭圆",
                selected: activeTool == .ellipse,
                action: #selector(actionSubEllipse)
            ))
            stack.addArrangedSubview(makeSubOptionButton(
                title: "填充",
                symbol: shapeFilled ? "square.fill" : "square",
                tooltip: "切换空心 / 半透明填充",
                selected: shapeFilled,
                action: #selector(actionSubToggleFill)
            ))
            stack.addArrangedSubview(makeBarDivider())

        case .arrow, .line:
            stack.addArrangedSubview(makeSubOptionButton(
                title: "箭头",
                symbol: "arrow.up.right",
                tooltip: "尖锐填充箭头",
                selected: activeTool == .arrow,
                action: #selector(actionSubArrow)
            ))
            stack.addArrangedSubview(makeSubOptionButton(
                title: "直线",
                symbol: "line.diagonal",
                tooltip: "直线",
                selected: activeTool == .line,
                action: #selector(actionSubLine)
            ))
            stack.addArrangedSubview(makeBarDivider())

        case .mosaic, .blur:
            stack.addArrangedSubview(makeSubOptionButton(
                title: "马赛克",
                symbol: "checkerboard.rectangle",
                tooltip: "像素块马赛克",
                selected: activeTool == .mosaic,
                action: #selector(actionSubMosaicPixel)
            ))
            stack.addArrangedSubview(makeSubOptionButton(
                title: "模糊",
                symbol: "camera.filters",
                tooltip: "高斯模糊",
                selected: activeTool == .blur,
                action: #selector(actionSubMosaicBlur)
            ))
            stack.addArrangedSubview(makeBarDivider())

        case .eraser:
            let hint = NSTextField(labelWithString: "点击或涂抹擦除")
            hint.font = .systemFont(ofSize: 11.5, weight: .regular)
            hint.textColor = NSColor.white.withAlphaComponent(0.75)
            stack.addArrangedSubview(hint)
            stack.addArrangedSubview(makeBarDivider())
            let clearBtn = makeSubOptionButton(
                title: "清空全部",
                symbol: "trash",
                tooltip: "清空当前所有标注 (可 ⌘Z 撤销)",
                selected: false,
                action: #selector(actionClearAnnotations)
            )
            clearAllButton = clearBtn
            stack.addArrangedSubview(clearBtn)

        default:
            break
        }

        // 2. Stroke / size presets (3 dots)
        if activeTool.usesStrokeWidth {
            let dotTint = activeTool.usesColor ? selectedColor.nsColor : NSColor.white
            for idx in 0..<3 {
                stack.addArrangedSubview(makeSizeDotButton(
                    index: idx,
                    selected: strokePresetIndex == idx,
                    tint: dotTint
                ))
            }
        }

        // 3. Color palette swatches (7 Snipaste-style swatches)
        if activeTool.usesColor {
            stack.addArrangedSubview(makeBarDivider())
            for (idx, color) in AnnotationColor.palette.enumerated() {
                stack.addArrangedSubview(makeColorSwatchButton(
                    color: color,
                    index: idx,
                    selected: color == selectedColor
                ))
            }
        }

        bar.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: bar.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: bar.trailingAnchor),
            stack.topAnchor.constraint(equalTo: bar.topAnchor),
            stack.bottomAnchor.constraint(equalTo: bar.bottomAnchor),
        ])

        bar.layoutSubtreeIfNeeded()
        let styleSize = bar.fittingSize
        let bounds = session.canvas.bounds
        let vGap: CGFloat = 5
        var sx = mainBarFrame.minX
        sx = max(8, min(sx, bounds.width - styleSize.width - 8))

        let sy: CGFloat
        if placedAboveSelection {
            let above = mainBarFrame.maxY + vGap
            if above + styleSize.height <= bounds.height - 8 {
                sy = above
            } else {
                sy = max(8, mainBarFrame.minY - styleSize.height - vGap)
            }
        } else {
            let below = mainBarFrame.minY - styleSize.height - vGap
            if below >= 8 {
                sy = below
            } else {
                sy = min(bounds.height - styleSize.height - 8, mainBarFrame.maxY + vGap)
            }
        }

        bar.frame = NSRect(x: round(sx), y: round(sy), width: ceil(styleSize.width), height: ceil(styleSize.height))
        session.canvas.addSubview(bar)
        styleBar = bar
    }

    private func hideActionBar() {
        actionBar?.removeFromSuperview()
        actionBar = nil
        styleBar?.removeFromSuperview()
        styleBar = nil
        undoButton = nil
        redoButton = nil
        clearAllButton = nil
    }

    private func makeToolIconButton(
        symbol: String,
        tooltip: String,
        selected: Bool,
        tintColor: NSColor? = nil,
        action: Selector
    ) -> NSButton {
        let btn = NSButton(title: "", target: self, action: action)
        btn.bezelStyle = .regularSquare
        btn.isBordered = false
        btn.toolTip = tooltip
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 7
        btn.layer?.backgroundColor = selected
            ? NSColor(srgbRed: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 0.90).cgColor
            : NSColor.white.withAlphaComponent(0.06).cgColor
        let cfg = NSImage.SymbolConfiguration(pointSize: 12.5, weight: selected ? .semibold : .medium)
        btn.image = NSImage(systemSymbolName: symbol, accessibilityDescription: tooltip)?.withSymbolConfiguration(cfg)
        btn.imagePosition = .imageOnly
        btn.contentTintColor = selected ? .white : (tintColor ?? NSColor.white.withAlphaComponent(0.92))
        btn.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            btn.widthAnchor.constraint(equalToConstant: 27),
            btn.heightAnchor.constraint(equalToConstant: 26),
        ])
        return btn
    }

    private func makeTextToolButton(tooltip: String, selected: Bool, action: Selector) -> NSButton {
        let btn = NSButton(title: "T", target: self, action: action)
        btn.bezelStyle = .regularSquare
        btn.isBordered = false
        btn.toolTip = tooltip
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 7
        btn.layer?.backgroundColor = selected
            ? NSColor(srgbRed: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 0.90).cgColor
            : NSColor.white.withAlphaComponent(0.06).cgColor
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 14.5, weight: .semibold),
            .foregroundColor: selected ? NSColor.white : NSColor.white.withAlphaComponent(0.92),
        ]
        btn.attributedTitle = NSAttributedString(string: "T", attributes: attrs)
        btn.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            btn.widthAnchor.constraint(equalToConstant: 27),
            btn.heightAnchor.constraint(equalToConstant: 26),
        ])
        return btn
    }

    private func makeSubOptionButton(
        title: String,
        symbol: String,
        tooltip: String,
        selected: Bool,
        action: Selector
    ) -> NSButton {
        let btn = NSButton(title: title, target: self, action: action)
        btn.bezelStyle = .regularSquare
        btn.isBordered = false
        btn.toolTip = tooltip
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 6
        btn.layer?.backgroundColor = selected
            ? NSColor.white.withAlphaComponent(0.22).cgColor
            : NSColor.white.withAlphaComponent(0.05).cgColor
        let cfg = NSImage.SymbolConfiguration(pointSize: 11, weight: .semibold)
        btn.image = NSImage(systemSymbolName: symbol, accessibilityDescription: tooltip)?.withSymbolConfiguration(cfg)
        btn.imagePosition = title.isEmpty ? .imageOnly : .imageLeading
        btn.contentTintColor = selected ? .white : NSColor.white.withAlphaComponent(0.84)
        if !title.isEmpty {
            btn.attributedTitle = NSAttributedString(
                string: " \(title)",
                attributes: [
                    .font: NSFont.systemFont(ofSize: 11.5, weight: selected ? .semibold : .regular),
                    .foregroundColor: selected ? NSColor.white : NSColor.white.withAlphaComponent(0.86),
                ]
            )
        }
        btn.translatesAutoresizingMaskIntoConstraints = false
        let minW: CGFloat = title.isEmpty ? 26 : max(52, CGFloat(title.count) * 13 + 28)
        NSLayoutConstraint.activate([
            btn.heightAnchor.constraint(equalToConstant: 24),
            btn.widthAnchor.constraint(greaterThanOrEqualToConstant: minW),
        ])
        return btn
    }

    private func makeSizeDotButton(index: Int, selected: Bool, tint: NSColor) -> NSButton {
        let btn = NSButton(title: "", target: self, action: #selector(actionSelectStrokePreset(_:)))
        btn.tag = index
        btn.bezelStyle = .regularSquare
        btn.isBordered = false
        let labels = ["细", "中", "粗"]
        btn.toolTip = "线条/字号：\(labels[max(0, min(2, index))]) (支持滚轮微调)"
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 6
        btn.layer?.backgroundColor = selected
            ? NSColor.white.withAlphaComponent(0.22).cgColor
            : NSColor.clear.cgColor

        let diameters: [CGFloat] = [5.5, 9.0, 13.0]
        let d = diameters[max(0, min(2, index))]
        let dot = CALayer()
        dot.frame = CGRect(x: (24 - d) * 0.5, y: (24 - d) * 0.5, width: d, height: d)
        dot.cornerRadius = d * 0.5
        dot.backgroundColor = tint.cgColor
        if tint.isEqual(NSColor.black) || (!selectedColor.isLight && activeTool.usesColor && selectedColor == .ink) {
            dot.borderWidth = 1.0
            dot.borderColor = NSColor.white.withAlphaComponent(0.65).cgColor
        }
        btn.layer?.addSublayer(dot)

        btn.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            btn.widthAnchor.constraint(equalToConstant: 24),
            btn.heightAnchor.constraint(equalToConstant: 24),
        ])
        return btn
    }

    private func makeColorSwatchButton(color: AnnotationColor, index: Int, selected: Bool) -> NSButton {
        let btn = NSButton(title: "", target: self, action: #selector(actionSelectColor(_:)))
        btn.tag = index
        btn.bezelStyle = .regularSquare
        btn.isBordered = false
        btn.toolTip = color.name
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 11

        let size: CGFloat = selected ? 16 : 14
        let swatch = CALayer()
        swatch.frame = CGRect(x: (22 - size) * 0.5, y: (22 - size) * 0.5, width: size, height: size)
        swatch.cornerRadius = size * 0.5
        swatch.backgroundColor = color.cgColor
        swatch.borderWidth = selected ? 2.0 : 1.0
        swatch.borderColor = selected
            ? NSColor.white.cgColor
            : (color.isLight ? NSColor.black.withAlphaComponent(0.35).cgColor : NSColor.white.withAlphaComponent(0.42).cgColor)
        if selected {
            swatch.shadowColor = color.cgColor
            swatch.shadowOpacity = 0.65
            swatch.shadowRadius = 3.5
            swatch.shadowOffset = .zero
        }
        btn.layer?.addSublayer(swatch)

        btn.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            btn.widthAnchor.constraint(equalToConstant: 22),
            btn.heightAnchor.constraint(equalToConstant: 22),
        ])
        return btn
    }

    private func makeActionButton(title: String, symbol: String, tooltip: String, accent: Bool, action: Selector) -> NSButton {
        let btn = NSButton(title: title, target: self, action: action)
        btn.bezelStyle = .regularSquare
        btn.isBordered = false
        btn.toolTip = tooltip
        btn.wantsLayer = true
        btn.layer?.cornerRadius = 7
        btn.layer?.backgroundColor = accent
            ? NSColor(srgbRed: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 0.92).cgColor
            : NSColor.white.withAlphaComponent(0.09).cgColor

        let cfg = NSImage.SymbolConfiguration(pointSize: 11.5, weight: .semibold)
        btn.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)?.withSymbolConfiguration(cfg)
        btn.imagePosition = title.isEmpty ? .imageOnly : .imageLeading
        btn.contentTintColor = .white
        if !title.isEmpty {
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 12, weight: .medium),
                .foregroundColor: NSColor.white,
            ]
            btn.attributedTitle = NSAttributedString(string: " \(title)", attributes: attrs)
        }
        btn.translatesAutoresizingMaskIntoConstraints = false
        let widthPadding: CGFloat = title.isEmpty ? 26 : max(54, CGFloat(title.count) * 13 + 30)
        NSLayoutConstraint.activate([
            btn.heightAnchor.constraint(equalToConstant: 26),
            btn.widthAnchor.constraint(greaterThanOrEqualToConstant: widthPadding),
        ])
        return btn
    }

    // MARK: - Toolbar Actions

    @objc private func actionToolShape() {
        let isActive = activeTool == .rectangle || activeTool == .ellipse
        selectTool(isActive ? .none : lastShapeTool)
    }
    @objc private func actionToolArrow() {
        let isActive = activeTool == .arrow || activeTool == .line
        selectTool(isActive ? .none : lastArrowTool)
    }
    @objc private func actionToolPen() {
        selectTool(activeTool == .pen ? .none : .pen)
    }
    @objc private func actionToolHighlighter() {
        selectTool(activeTool == .highlighter ? .none : .highlighter)
    }
    @objc private func actionToolMosaic() {
        let isActive = activeTool == .mosaic || activeTool == .blur
        selectTool(isActive ? .none : lastMosaicTool)
    }
    @objc private func actionToolText() {
        selectTool(activeTool == .text ? .none : .text)
    }
    @objc private func actionToolEraser() {
        selectTool(activeTool == .eraser ? .none : .eraser)
    }

    @objc private func actionSubRect() { selectTool(.rectangle) }
    @objc private func actionSubEllipse() { selectTool(.ellipse) }
    @objc private func actionSubToggleFill() {
        shapeFilled.toggle()
        if let session = sessions[activeDisplayID], let rect = session.canvas.activeRectLocal {
            updateSelectionBadgeHint(in: session)
            presentActionBar(for: rect, in: session)
        }
    }
    @objc private func actionSubArrow() { selectTool(.arrow) }
    @objc private func actionSubLine() { selectTool(.line) }
    @objc private func actionSubMosaicPixel() { selectTool(.mosaic) }
    @objc private func actionSubMosaicBlur() { selectTool(.blur) }

    @objc private func actionSelectStrokePreset(_ sender: NSButton) {
        strokePresetIndex = max(0, min(2, sender.tag))
        customStrokeWidth = nil
        customFontSize = nil
        customMosaicIntensity = nil
        applyCurrentStyleToActiveTextView()
        if let session = sessions[activeDisplayID], let rect = session.canvas.activeRectLocal {
            updateSelectionBadgeHint(in: session)
            presentActionBar(for: rect, in: session)
        }
    }

    @objc private func actionSelectColor(_ sender: NSButton) {
        let idx = sender.tag
        guard AnnotationColor.palette.indices.contains(idx) else { return }
        selectedColor = AnnotationColor.palette[idx]
        applyCurrentStyleToActiveTextView()
        if let session = sessions[activeDisplayID], let rect = session.canvas.activeRectLocal {
            presentActionBar(for: rect, in: session)
        }
    }

    @objc private func actionUndo() {
        commitInlineTextIfNeeded()
        if annotationStore.undo() {
            sessions[activeDisplayID]?.canvas.redrawAnnotations()
            refreshUndoRedoButtons()
        }
    }

    @objc private func actionRedo() {
        commitInlineTextIfNeeded()
        if annotationStore.redo() {
            sessions[activeDisplayID]?.canvas.redrawAnnotations()
            refreshUndoRedoButtons()
        }
    }

    @objc private func actionClearAnnotations() {
        commitInlineTextIfNeeded()
        annotationStore.clearAll()
        sessions[activeDisplayID]?.canvas.redrawAnnotations()
        refreshUndoRedoButtons()
    }

    @objc private func actionAskQuickChat() { finishWith(.askQuickChat) }
    @objc private func actionPin() { finishWith(.pin) }
    @objc private func actionSendToClip() { finishWith(.sendToClip) }
    @objc private func actionCopy() { finishWith(.copy) }
    @objc private func actionSave() { finishWith(.save) }
    @objc private func actionCancel() { cancelCapture() }

    private enum FinishKind {
        case askQuickChat, pin, sendToClip, copy, save
    }

    private func finishWith(_ kind: FinishKind) {
        commitInlineTextIfNeeded()
        guard let session = sessions[activeDisplayID],
              let localRect = session.canvas.activeRectLocal,
              localRect.width >= 4,
              localRect.height >= 4 else {
            cancelCapture()
            return
        }

        let globalRect = NSRect(
            x: session.spec.frame.minX + localRect.minX,
            y: session.spec.frame.minY + localRect.minY,
            width: localRect.width,
            height: localRect.height
        ).integral

        guard let pixelRect = ScreenCoordinateConverter.pixelCropRect(
            selectionAppKitRect: globalRect,
            displayAppKitFrame: session.spec.frame,
            imagePixelWidth: session.cgImage.width,
            imagePixelHeight: session.cgImage.height
        ), let rawCropped = session.cgImage.cropping(to: pixelRect) else {
            cancelCapture()
            return
        }

        // Composite annotations at full Retina resolution (0ms zero-copy passthrough when empty)
        let finalImage = ScreenshotAnnotationRenderer.composite(
            croppedImage: rawCropped,
            selectionLocalRect: localRect,
            annotations: annotationStore.items
        )

        // Resolve the best source metadata (hovered window owner if known, else frontmost app)
        let centerPt = NSPoint(x: globalRect.midX, y: globalRect.midY)
        let hoveredWindow = SnapBoxResolver.topmostWindow(at: centerPt, in: zOrderedWindows)
        let origin = CapturedImageOrigin(
            appName: (hoveredWindow?.ownerName.isEmpty == false ? hoveredWindow!.ownerName : frontmostOrigin.appName),
            bundleId: frontmostOrigin.bundleId,
            windowTitle: (hoveredWindow?.label.isEmpty == false ? hoveredWindow!.label : frontmostOrigin.windowTitle)
        )

        // For pinning, emit callback BEFORE tearing down the overlay so the pinned panel appears
        // at the exact same pixel frame with zero flicker and sub-3ms perceived latency!
        switch kind {
        case .pin:
            callbacks.onFinish(.pin(finalImage, globalRect, origin))
            teardownAll()
        case .askQuickChat:
            teardownAll()
            callbacks.onFinish(.askQuickChat(finalImage, globalRect, origin))
        case .sendToClip:
            teardownAll()
            callbacks.onFinish(.sendToClip(finalImage, globalRect, origin))
        case .copy:
            teardownAll()
            callbacks.onFinish(.copy(finalImage, origin))
        case .save:
            teardownAll()
            callbacks.onFinish(.save(finalImage, origin))
        }
    }

    private func clearInactiveDisplayVisuals(except displayID: CGDirectDisplayID) {
        for (did, sess) in sessions where did != displayID {
            sess.canvas.activeRectLocal = nil
            sess.canvas.isSelectionLocked = false
            sess.canvas.showLoupe = false
        }
    }

    private func teardownAll() {
        resetAnnotationToolAndDrafts()
        annotationStore.resetForNewSession()
        hideActionBar()
        axGeneration &+= 1
        phase = .hovering
        currentHierarchy = []
        lastAxCandidates = []
        axBoxPoolByWindow.removeAll()
        preferredDepthIndex = 0
        userLockedDepth = false
        lastPickedWindowNumber = 0
        lastPickedRect = nil
        for (_, sess) in sessions {
            sess.panel.orderOut(nil)
            sess.panel.close()
        }
        sessions.removeAll()
        NSCursor.arrow.set()
    }

    // MARK: - 4-Layer Open-Source-Inspired Auto Box Detection (CGWindow + Enhanced AX + Pixel Edge + Dual Vision Contours)

    private static let ignoredWindowOwners: Set<String> = [
        "Window Server",
        "Dock",
        "Notification Center",
        "Control Center",
        "SystemUIServer",
        "WindowManager",
        "Wallpaper",
        "TextInputMenuAgent",
        "CursorUIViewService",
        "Spotlight",
        "AutoFill",
        "loginwindow",
        "UniversalControl",
    ]

    private static let containerAXRoles: Set<String> = [
        "AXWindow",
        "AXScrollArea",
        "AXWebArea",
        "AXSplitGroup",
        "AXGroup",
        "AXTabGroup",
        "AXList",
        "AXOutline",
        "AXTable",
        "AXSheet",
        "AXDrawer",
        "AXToolbar",
    ]

    private static let viewportAXRoles: Set<String> = [
        "AXScrollArea",
        "AXWebArea",
        "AXSplitGroup",
        "AXWindow",
    ]

    private static func displayID(for screen: NSScreen) -> CGDirectDisplayID {
        (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? CGMainDisplayID()
    }

    /// Tier 1 (0ms): Snapshots real on-screen windows in front-to-back z-order via CoreGraphics,
    /// filtering out system ghost overlays, Finder desktop backdrop, and Siling's own floating panels.
    private static func snapshotVisibleWindows(primaryHeight: CGFloat, screenFrames: [CGRect]) -> [SnapBoxCandidate] {
        guard let rawList = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] else {
            return []
        }

        let myPID = ProcessInfo.processInfo.processIdentifier
        var result: [SnapBoxCandidate] = []
        for entry in rawList {
            if let isOnscreen = entry[kCGWindowIsOnscreen as String] as? Bool, !isOnscreen {
                continue
            }
            let layer = (entry[kCGWindowLayer as String] as? Int) ?? 0
            // Keep normal app windows (0) and standard floating palettes/popovers (<= 8), skip system banners
            guard layer >= 0 && layer <= 8 else { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? Double) ?? 1.0
            guard alpha > 0.05 else { continue }

            let pid = pid_t((entry[kCGWindowOwnerPID as String] as? Int32) ?? 0)
            // Never let Siling's own floating pet/dock/toast/overlay panels hijack window detection
            // (keep Siling's layer-0 main workspace window so users can still screenshot Siling itself!)
            if pid == myPID && layer != 0 {
                continue
            }

            let ownerName = (entry[kCGWindowOwnerName as String] as? String) ?? ""
            if ignoredWindowOwners.contains(ownerName) {
                continue
            }

            guard let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
                  let cgRect = CGRect(dictionaryRepresentation: boundsDict),
                  cgRect.width >= 28,
                  cgRect.height >= 28 else {
                continue
            }

            let winNum = (entry[kCGWindowNumber as String] as? Int) ?? 0
            let title = (entry[kCGWindowName as String] as? String) ?? ""
            let appKitRect = ScreenCoordinateConverter.cgToAppKitRect(cgRect, primaryScreenHeight: primaryHeight)

            // Skip Finder's full-screen desktop backdrop window (untitled window filling an entire display)
            if ownerName == "Finder" && title.isEmpty {
                let isDesktopBackdrop = screenFrames.contains { frame in
                    abs(appKitRect.width - frame.width) <= 4 && abs(appKitRect.height - frame.height) <= 28
                }
                if isDesktopBackdrop { continue }
            }

            result.append(
                SnapBoxCandidate(
                    rect: appKitRect,
                    source: .window,
                    label: title,
                    ownerName: ownerName,
                    ownerPID: pid,
                    windowNumber: winNum
                )
            )
        }
        return result
    }

    /// Enables Chromium / Electron / WebKit accessibility trees on demand (`AXEnhancedUserInterface` + `AXManualAccessibility`)
    /// so browsers, VS Code, Antigravity, Slack, Notion, etc. expose internal UI panels & buttons to hit-testing.
    private static func enableEnhancedAccessibilityIfNeeded(for pid: pid_t) {
        guard pid > 0, axPrewarmCache.markIfNeeded(pid) else { return }
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, 0.15)
        AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
        AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }

    /// Tier 2 (~3-8ms background, macshot / Snipaste inspired):
    /// Queries target PID via `AXUIElementCopyElementAtPosition`, drills DOWN into visible children
    /// when AX stops at a coarse container, walks UP the parent chain, and clips every box to its enclosing scroll viewport!
    private static func queryAXElementHierarchy(
        atAppKitPoint point: NSPoint,
        targetWindow: SnapBoxCandidate?,
        primaryHeight: CGFloat
    ) -> [SnapBoxCandidate] {
        guard let targetWindow, targetWindow.ownerPID > 0 else { return [] }
        enableEnhancedAccessibilityIfNeeded(for: targetWindow.ownerPID)

        let cgPt = ScreenCoordinateConverter.appKitToCGPoint(point, primaryScreenHeight: primaryHeight)
        let axApp = AXUIElementCreateApplication(targetWindow.ownerPID)
        AXUIElementSetMessagingTimeout(axApp, 0.12)

        var hitElement: AXUIElement?
        let status = AXUIElementCopyElementAtPosition(axApp, Float(cgPt.x), Float(cgPt.y), &hitElement)

        var startElem: AXUIElement? = (status == .success ? hitElement : nil)
        if startElem == nil {
            // Fallback: locate the matching AXWindow by frame and drill down from it
            startElem = findMatchingAXWindow(in: axApp, matchingAppKitRect: targetWindow.rect, primaryHeight: primaryHeight)
        }
        guard let rootHit = startElem else { return [] }

        // 1. Drill DOWN into visible children if `rootHit` is a coarse container (fixes SwiftUI, WebKit, Electron, AppKit scrollviews)
        let deepest = drillDownToDeepestContainingElement(from: rootHit, cgPoint: cgPt, maxDepth: 6)

        // 2. Walk UP from deepest element to AXWindow, collecting raw nodes
        struct RawAXNode {
            let cgRect: CGRect
            let role: String
            let label: String
        }

        var chain: [RawAXNode] = []
        var current: AXUIElement? = deepest
        for _ in 0..<18 {
            guard let elem = current else { break }
            let role = axStringAttribute(elem, kAXRoleAttribute) ?? ""
            if role == kAXApplicationRole { break }
            if let cgRect = axFrame(of: elem),
               cgRect.width >= 10,
               cgRect.height >= 10 {
                let friendly = friendlyAXLabel(role: role, roleDesc: axStringAttribute(elem, kAXRoleDescriptionAttribute))
                chain.append(RawAXNode(cgRect: cgRect, role: role, label: friendly))
            }
            var parentValue: CFTypeRef?
            guard AXUIElementCopyAttributeValue(elem, kAXParentAttribute as CFString, &parentValue) == .success,
                  let parentRef = parentValue,
                  CFGetTypeID(parentRef) == AXUIElementGetTypeID() else {
                break
            }
            current = unsafeBitCast(parentRef, to: AXUIElement.self)
        }

        // 3. Clip each inner node to its enclosing scroll/window viewport (walking outermost -> innermost)
        let targetCGWinRect = ScreenCoordinateConverter.appKitToCGRect(targetWindow.rect, primaryScreenHeight: primaryHeight)
        var currentViewport = targetCGWinRect
        var out: [SnapBoxCandidate] = []
        out.reserveCapacity(chain.count)

        for node in chain.reversed() {
            let clippedCG = node.cgRect.intersection(currentViewport)
            guard !clippedCG.isNull,
                  clippedCG.width >= SnapBoxResolver.minBoxDimension,
                  clippedCG.height >= SnapBoxResolver.minBoxDimension else {
                continue
            }
            if viewportAXRoles.contains(node.role) {
                currentViewport = clippedCG
            }
            if node.role == "AXMenuBar" || node.role == "AXGrowArea" {
                continue
            }
            let appKitRect = ScreenCoordinateConverter.cgToAppKitRect(clippedCG, primaryScreenHeight: primaryHeight)
            out.append(
                SnapBoxCandidate(
                    rect: appKitRect,
                    source: .axElement,
                    label: node.label,
                    ownerName: targetWindow.ownerName,
                    ownerPID: targetWindow.ownerPID,
                    windowNumber: targetWindow.windowNumber
                )
            )
        }
        return out
    }

    private static func findMatchingAXWindow(
        in axApp: AXUIElement,
        matchingAppKitRect targetAppKit: CGRect,
        primaryHeight: CGFloat
    ) -> AXUIElement? {
        var winVal: CFTypeRef?
        guard AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winVal) == .success,
              let windows = winVal as? [AXUIElement] else {
            return nil
        }
        let targetCG = ScreenCoordinateConverter.appKitToCGRect(targetAppKit, primaryScreenHeight: primaryHeight)
        var best: AXUIElement?
        var bestIoU: CGFloat = 0.25
        for win in windows.prefix(12) {
            if let f = axFrame(of: win) {
                let score = SnapBoxResolver.iou(f, targetCG)
                if score > bestIoU {
                    bestIoU = score
                    best = win
                }
            }
        }
        return best
    }

    private static func drillDownToDeepestContainingElement(
        from start: AXUIElement,
        cgPoint: CGPoint,
        maxDepth: Int
    ) -> AXUIElement {
        var current = start
        var currentArea = axFrame(of: start).map { $0.width * $0.height } ?? CGFloat.greatestFiniteMagnitude

        for _ in 0..<maxDepth {
            let role = axStringAttribute(current, kAXRoleAttribute) ?? ""
            guard containerAXRoles.contains(role) || currentArea > 90_000 else {
                break
            }
            let children = axChildren(of: current, limit: 64)
            guard !children.isEmpty else { break }

            var bestChild: AXUIElement?
            var bestArea = currentArea
            for child in children {
                guard let f = axFrame(of: child),
                      f.width >= SnapBoxResolver.minBoxDimension,
                      f.height >= SnapBoxResolver.minBoxDimension,
                      f.contains(cgPoint) else {
                    continue
                }
                let area = f.width * f.height
                if area < bestArea - 16 || (bestChild == nil && area <= currentArea + 16) {
                    bestArea = area
                    bestChild = child
                }
            }
            guard let next = bestChild else { break }
            current = next
            currentArea = bestArea
        }
        return current
    }

    private static func axChildren(of element: AXUIElement, limit: Int) -> [AXUIElement] {
        var val: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, kAXVisibleChildrenAttribute as CFString, &val) == .success,
           let list = val as? [AXUIElement], !list.isEmpty {
            return Array(list.prefix(limit))
        }
        val = nil
        if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &val) == .success,
           let list = val as? [AXUIElement], !list.isEmpty {
            return Array(list.prefix(limit))
        }
        return []
    }

    private static func axFrame(of element: AXUIElement) -> CGRect? {
        // Fast single-IPC path: AXFrame returns CGRect directly on most macOS/AppKit/Chromium elements
        var frameRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, "AXFrame" as CFString, &frameRef) == .success,
           let fVal = frameRef,
           CFGetTypeID(fVal) == AXValueGetTypeID() {
            var rect = CGRect.zero
            if AXValueGetValue(unsafeBitCast(fVal, to: AXValue.self), .cgRect, &rect) {
                return rect
            }
        }
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let pVal = posRef,
              let sVal = sizeRef,
              CFGetTypeID(pVal) == AXValueGetTypeID(),
              CFGetTypeID(sVal) == AXValueGetTypeID() else {
            return nil
        }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard AXValueGetValue(unsafeBitCast(pVal, to: AXValue.self), .cgPoint, &pt),
              AXValueGetValue(unsafeBitCast(sVal, to: AXValue.self), .cgSize, &sz) else {
            return nil
        }
        return CGRect(origin: pt, size: sz)
    }

    private static func axStringAttribute(_ element: AXUIElement, _ attr: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attr as CFString, &value) == .success,
              let str = value as? String,
              !str.isEmpty else {
            return nil
        }
        return str
    }

    private static func friendlyAXLabel(role: String, roleDesc: String?) -> String {
        switch role {
        case "AXButton", "AXPopUpButton", "AXMenuButton": return "按钮"
        case "AXTextField", "AXTextArea", "AXComboBox", "AXSearchField": return "输入框"
        case "AXImage": return "图片"
        case "AXToolbar": return "工具栏"
        case "AXTabGroup": return "标签栏"
        case "AXScrollArea": return "滚动区"
        case "AXSplitGroup": return "分栏区"
        case "AXWebArea": return "网页区域"
        case "AXList", "AXOutline", "AXTable": return "列表/表格"
        case "AXRow", "AXCell": return "列表项"
        case "AXStaticText": return "文本块"
        case "AXLink": return "链接"
        case "AXGroup": return "面板/区块"
        case "AXWindow": return "窗口"
        default:
            if let d = roleDesc, !d.isEmpty, d.count <= 14 {
                return d
            }
            return "UI 元素"
        }
    }

    /// Tier 3a (~4ms pure Swift Pixel-Edge Detector) + Tier 3b (~18ms Dual-Polarity Vision Contours & Rectangles):
    /// Detects dark/light UI cards, code blocks, embedded photos, tables, PDF figures, and charts without AX permissions.
    private func runVisionRectanglesAsync(cgImage: CGImage, displayID: CGDirectDisplayID, displayFrame: NSRect) {
        visionQueue.async { [weak self] in
            // 3a. Sub-6ms pure-Swift axis-aligned pixel edge box detector (delivered immediately!)
            let edgeBoxes = VisualEdgeBoxDetector.detectBoxes(in: cgImage, displayFrame: displayFrame)
            if !edgeBoxes.isEmpty {
                DispatchQueue.main.async { [weak self] in
                    guard let self, var session = self.sessions[displayID] else { return }
                    session.edgeBoxes = edgeBoxes
                    self.sessions[displayID] = session
                    if case .hovering = self.phase, self.activeDisplayID == displayID {
                        let topWin = SnapBoxResolver.topmostWindow(at: self.lastHoverGlobalPoint, in: self.zOrderedWindows)
                        let pooled = self.cachedAxCandidates(
                            at: self.lastHoverGlobalPoint,
                            windowNumber: topWin?.windowNumber ?? 0
                        )
                        self.updateHoverHierarchy(
                            at: self.lastHoverGlobalPoint,
                            displayID: displayID,
                            axCandidates: pooled
                        )
                    }
                }
            }

            // 3b. Dual-polarity VNDetectContoursRequest (Light + Dark mode, eSearch OpenCV findContours equivalent)
            // + VNDetectRectanglesRequest in a single GPU/ANE Vision pass!
            // Keep maximumImageDimension at 512 (instead of 960) to avoid quadratic EPolygonList::verifyList
            // CPU spikes on text-dense displays while preserving >= 24x18pt card/chart box precision.
            let contourLight = VNDetectContoursRequest()
            contourLight.contrastAdjustment = 1.5
            contourLight.detectsDarkOnLight = true
            contourLight.maximumImageDimension = 512

            let contourDark = VNDetectContoursRequest()
            contourDark.contrastAdjustment = 1.5
            contourDark.detectsDarkOnLight = false
            contourDark.maximumImageDimension = 512

            let rectReq = VNDetectRectanglesRequest()
            rectReq.maximumObservations = 28
            rectReq.minimumSize = 0.025
            rectReq.minimumAspectRatio = 0.12
            rectReq.quadratureTolerance = 18.0
            rectReq.minimumConfidence = 0.50

            let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
            try? handler.perform([contourLight, contourDark, rectReq])

            var boxes: [SnapBoxCandidate] = []
            for obs in rectReq.results ?? [] {
                let rect = ScreenCoordinateConverter.visionNormalizedRectToAppKit(
                    obs.boundingBox,
                    displayAppKitFrame: displayFrame
                )
                if rect.width >= 24 && rect.height >= 18 {
                    boxes.append(SnapBoxCandidate(rect: rect.integral, source: .visionRect, label: "图表/方框"))
                }
            }

            let contourObsList = (contourLight.results ?? []) + (contourDark.results ?? [])
            for obs in contourObsList {
                Self.collectRectangularContours(
                    obs.topLevelContours,
                    depth: 0,
                    displayFrame: displayFrame,
                    into: &boxes
                )
                if boxes.count >= 140 { break }
            }

            guard !boxes.isEmpty else { return }
            DispatchQueue.main.async { [weak self] in
                guard let self, var session = self.sessions[displayID] else { return }
                session.visionBoxes = boxes
                self.sessions[displayID] = session
                if case .hovering = self.phase, self.activeDisplayID == displayID {
                    let topWin = SnapBoxResolver.topmostWindow(at: self.lastHoverGlobalPoint, in: self.zOrderedWindows)
                    let pooled = self.cachedAxCandidates(
                        at: self.lastHoverGlobalPoint,
                        windowNumber: topWin?.windowNumber ?? 0
                    )
                    self.updateHoverHierarchy(
                        at: self.lastHoverGlobalPoint,
                        displayID: displayID,
                        axCandidates: pooled
                    )
                }
            }
        }
    }

    private static func collectRectangularContours(
        _ contours: [VNContour],
        depth: Int,
        displayFrame: CGRect,
        into out: inout [SnapBoxCandidate]
    ) {
        guard depth <= 2, out.count < 140 else { return }
        for contour in contours {
            let bbox = contour.normalizedPath.boundingBox
            let normArea = bbox.width * bbox.height
            if normArea >= 0.00045 && normArea <= 0.90 && bbox.width >= 0.015 && bbox.height >= 0.015 {
                let appKitRect = ScreenCoordinateConverter.visionNormalizedRectToAppKit(
                    bbox,
                    displayAppKitFrame: displayFrame
                ).integral
                let aspect = max(
                    appKitRect.width / max(1, appKitRect.height),
                    appKitRect.height / max(1, appKitRect.width)
                )
                if appKitRect.width >= 24 && appKitRect.height >= 18 && aspect <= 16.0 {
                    // Check rectangularity / compactness using simplified polygon area vs bounding box area
                    if let poly = try? contour.polygonApproximation(epsilon: 0.025),
                       poly.pointCount >= 4 && poly.pointCount <= 12 {
                        let pts = poly.normalizedPoints
                        var twiceArea: Float = 0
                        for i in 0..<pts.count {
                            let a = pts[i]
                            let b = pts[(i + 1) % pts.count]
                            twiceArea += a.x * b.y - b.x * a.y
                        }
                        let polyArea = CGFloat(abs(twiceArea) * 0.5)
                        let fillRatio = polyArea / max(0.00001, normArea)
                        if fillRatio >= 0.72 &&
                            !out.contains(where: {
                                SnapBoxResolver.nearlyEqual($0.rect, appKitRect, tolerance: 6.0) ||
                                SnapBoxResolver.iou($0.rect, appKitRect) >= 0.88
                            }) {
                            out.append(SnapBoxCandidate(rect: appKitRect, source: .visionRect, label: "轮廓区块"))
                            if out.count >= 140 { return }
                        }
                    }
                }
            }
            if !contour.childContours.isEmpty {
                collectRectangularContours(contour.childContours, depth: depth + 1, displayFrame: displayFrame, into: &out)
                if out.count >= 140 { return }
            }
        }
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? {
        indices.contains(index) ? self[index] : nil
    }
}
