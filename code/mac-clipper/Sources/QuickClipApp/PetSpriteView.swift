import AppKit
import ImageIO
import QuickClipCore

/// High-craft native macOS Retina sprite renderer for Codex V1/V2 transparent pet atlases.
///
/// Features:
/// - Zero-copy CGImage cell caching from PNG/WebP sprite sheets via Apple ImageIO
/// - Soft elliptical ground contact shadow that responds dynamically to jumping & dragging
/// - Subtle drop-target welcome halo when dragging files/links onto the pet
/// - Imperceptible alpha-safe hit capsule over the character's core silhouette so clicks/drags
///   never slip through tiny gaps between boots or hair while surrounding space stays click-through
final class PetSpriteView: NSView {
    private var package: PetPackage?
    private var atlasImage: CGImage?
    private var atlasWidth: Int = 0
    private var atlasHeight: Int = 0
    private var totalRows: Int = PetSpriteGrid.v2Rows
    private var cellCache: [Int: CGImage] = [:]

    private var currentFrame: PetRenderFrame = PetRenderFrame(row: 0, column: 0, state: .idle)
    var isDraggingVisual: Bool = false {
        didSet {
            if oldValue != isDraggingVisual {
                needsDisplay = true
            }
        }
    }
    var isDropTargeted: Bool = false {
        didSet {
            if oldValue != isDropTargeted {
                needsDisplay = true
            }
        }
    }
    var isHoveredVisual: Bool = false {
        didSet {
            if oldValue != isHoveredVisual {
                needsDisplay = true
            }
        }
    }

    var onRightClick: ((NSEvent) -> Void)?

    var loadedPackage: PetPackage? { package }
    var supportsLookDirections: Bool {
        (package?.supportsLookDirections ?? false) && totalRows >= PetSpriteGrid.v2Rows
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not implemented") }

    override var isOpaque: Bool { false }

    @discardableResult
    func load(package next: PetPackage) -> Bool {
        if package?.spritesheetURL == next.spritesheetURL && atlasImage != nil {
            package = next
            return true
        }
        guard let src = CGImageSourceCreateWithURL(next.spritesheetURL as CFURL, nil),
              let cgImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
            return false
        }
        package = next
        atlasImage = cgImage
        atlasWidth = cgImage.width
        atlasHeight = cgImage.height
        totalRows = PetSpriteGrid.rowCount(
            for: next.spriteVersionNumber,
            imageHeight: cgImage.height,
            imageWidth: cgImage.width
        )
        cellCache.removeAll(keepingCapacity: true)
        needsDisplay = true
        return true
    }

    func update(frame next: PetRenderFrame) {
        if next.row != currentFrame.row
            || next.column != currentFrame.column
            || abs(next.jumpLiftProgress - currentFrame.jumpLiftProgress) > 0.01 {
            currentFrame = next
            needsDisplay = true
        } else {
            currentFrame = next
        }
    }

    /// Tight interactive hit rectangle inside the sprite cell (avoids dead transparent corners).
    var interactiveHitRect: NSRect {
        bounds.insetBy(dx: bounds.width * 0.14, dy: bounds.height * 0.04)
    }

    /// Head/eye center in view coordinates for accurate 16-direction cursor gaze.
    var headCenterInView: NSPoint {
        NSPoint(x: bounds.midX, y: bounds.minY + bounds.height * 0.62)
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden, alphaValue > 0.01 else { return nil }
        let local = convert(point, from: superview)
        return interactiveHitRect.contains(local) ? self : nil
    }

    override func rightMouseDown(with event: NSEvent) {
        if let onRightClick {
            onRightClick(event)
            return
        }
        super.rightMouseDown(with: event)
    }

    private func cachedCell(row: Int, column: Int) -> CGImage? {
        guard let atlas = atlasImage else { return nil }
        let clampedRow = max(0, min(totalRows - 1, row))
        let clampedCol = max(0, min(PetSpriteGrid.columns - 1, column))
        let key = clampedRow * 16 + clampedCol
        if let existing = cellCache[key] {
            return existing
        }
        let rect = PetSpriteGrid.cropRect(
            row: clampedRow,
            column: clampedCol,
            imageWidth: atlasWidth,
            imageHeight: atlasHeight,
            totalRows: totalRows
        )
        guard let cropped = atlas.cropping(to: rect) else { return nil }
        cellCache[key] = cropped
        return cropped
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.saveGState()
        defer { ctx.restoreGState() }

        // 1. Imperceptible hit-testing capsule over the character's body bounds so macOS WindowServer
        //    routes clicks/drags reliably even across tiny transparent gaps between boots or hair.
        let hitPath = CGPath(
            roundedRect: interactiveHitRect,
            cornerWidth: interactiveHitRect.width * 0.34,
            cornerHeight: interactiveHitRect.width * 0.34,
            transform: nil
        )
        ctx.setFillColor(NSColor.white.withAlphaComponent(0.004).cgColor)
        ctx.addPath(hitPath)
        ctx.fillPath()

        // 2. Soft grounded contact shadow / drop-target welcome glow beneath her boots
        let lift = max(0, min(1, currentFrame.jumpLiftProgress))
        let dragBoost: CGFloat = isDraggingVisual ? 0.35 : 0.0
        let shadowScale = max(0.55, 1.0 - lift * 0.34 - dragBoost * 0.12)
        let shadowW = bounds.width * 0.48 * shadowScale
        let shadowH = max(5.0, bounds.height * 0.075 * shadowScale)
        let shadowRect = CGRect(
            x: bounds.midX - shadowW * 0.5,
            y: 2.0,
            width: shadowW,
            height: shadowH
        )

        if isDropTargeted {
            let haloRect = shadowRect.insetBy(dx: -8, dy: -3)
            ctx.setFillColor(NSColor.systemTeal.withAlphaComponent(0.30).cgColor)
            ctx.fillEllipse(in: haloRect)
            ctx.setStrokeColor(NSColor.systemTeal.withAlphaComponent(0.85).cgColor)
            ctx.setLineWidth(1.5)
            ctx.strokeEllipse(in: haloRect)
        } else {
            let baseAlpha: CGFloat = isDraggingVisual ? 0.12 : (isHoveredVisual ? 0.21 : 0.16)
            let shadowAlpha = baseAlpha * (1.0 - lift * 0.45)
            ctx.setFillColor(NSColor.black.withAlphaComponent(shadowAlpha).cgColor)
            ctx.fillEllipse(in: shadowRect)
        }

        // 3. Draw crisp Retina sprite cell
        guard let cell = cachedCell(row: currentFrame.row, column: currentFrame.column) else {
            // Minimal graceful fallback badge if no spritesheet is available
            let fallbackRect = bounds.insetBy(dx: bounds.width * 0.22, dy: bounds.height * 0.22)
            ctx.setFillColor(NSColor.systemPink.withAlphaComponent(0.22).cgColor)
            ctx.fillEllipse(in: fallbackRect)
            return
        }

        let drawOffsetY: CGFloat = isDraggingVisual ? 3.0 : 0.0
        let spriteRect = CGRect(
            x: bounds.minX,
            y: bounds.minY + 3.0 + drawOffsetY,
            width: bounds.width,
            height: max(1, bounds.height - 3.0)
        )
        ctx.interpolationQuality = .high
        ctx.setShouldAntialias(true)
        ctx.draw(cell, in: spriteRect)
    }
}
