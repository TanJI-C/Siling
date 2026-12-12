import AppKit
import ImageIO
import SilingCore

/// High-craft native macOS Retina sprite renderer for Codex V1/V2 transparent pet atlases
/// plus optional Siling companion extra-action sprite sheets (`extra-actions.webp`).
///
/// Features:
/// - Zero-copy CGImage cell caching from PNG/WebP sprite sheets via Apple ImageIO
/// - Soft elliptical ground contact shadow that responds dynamically to jumping, dragging & edge-clinging
/// - Subtle drop-target welcome halo when dragging files/links onto the pet
/// - Imperceptible alpha-safe hit capsule over the character's core silhouette (shifting flush to the
///   clinging side when docked to a screen edge so the unused half stays click-through)
final class PetSpriteView: NSView {
    private var package: PetPackage?
    private var atlasImage: CGImage?
    private var atlasWidth: Int = 0
    private var atlasHeight: Int = 0
    private var totalRows: Int = PetSpriteGrid.v2Rows
    private var cellCache: [Int: CGImage] = [:]

    private var extraAtlasImage: CGImage?
    private var extraAtlasWidth: Int = 0
    private var extraAtlasHeight: Int = 0
    private var extraTotalRows: Int = 0
    private var extraCellCache: [Int: CGImage] = [:]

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
    /// Optional logical 1.0x sprite dimensions when hosted inside an expanded center-stage canvas.
    /// When `nil`, the sprite fills `bounds` directly (normal mode).
    var spriteBaseSize: CGSize? = nil {
        didSet {
            if oldValue != spriteBaseSize {
                needsDisplay = true
            }
        }
    }
    /// Smooth scale multiplier applied around the pet's bottom-center feet anchor during center-stage motion.
    var spriteRenderScale: CGFloat = 1.0 {
        didSet {
            if abs(oldValue - spriteRenderScale) > 0.002 {
                needsDisplay = true
            }
        }
    }
    /// Subtle ground spotlight halo alpha (`0...1`) shown while perched atop the centered break popup.
    var centerStageSpotlightAlpha: CGFloat = 0.0 {
        didSet {
            if abs(oldValue - centerStageSpotlightAlpha) > 0.008 {
                needsDisplay = true
            }
        }
    }
    var centerStageSpotlightColor: NSColor = NSColor(srgbRed: 0.94, green: 0.34, blue: 0.44, alpha: 1.0) {
        didSet {
            if oldValue != centerStageSpotlightColor {
                needsDisplay = true
            }
        }
    }

    var onRightClick: ((NSEvent) -> Void)?

    var loadedPackage: PetPackage? { package }
    var supportsLookDirections: Bool {
        (package?.supportsLookDirections ?? false) && totalRows >= PetSpriteGrid.v2Rows
    }
    var hasExtraAtlas: Bool {
        extraAtlasImage != nil && extraTotalRows > 0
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
        if package?.spritesheetURL == next.spritesheetURL
            && package?.extraSpritesheetURL == next.extraSpritesheetURL
            && atlasImage != nil {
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

        extraAtlasImage = nil
        extraAtlasWidth = 0
        extraAtlasHeight = 0
        extraTotalRows = 0
        extraCellCache.removeAll(keepingCapacity: true)

        if let extraURL = next.extraSpritesheetURL,
           let extraSrc = CGImageSourceCreateWithURL(extraURL as CFURL, nil),
           let extraCG = CGImageSourceCreateImageAtIndex(extraSrc, 0, nil) {
            extraAtlasImage = extraCG
            extraAtlasWidth = extraCG.width
            extraAtlasHeight = extraCG.height
            extraTotalRows = PetSpriteGrid.extraRowCount(
                imageHeight: extraCG.height,
                imageWidth: extraCG.width,
                declaredActions: next.extraActions
            )
        }

        needsDisplay = true
        return true
    }

    func update(frame next: PetRenderFrame) {
        if next.atlasSlot != currentFrame.atlasSlot
            || next.row != currentFrame.row
            || next.column != currentFrame.column
            || next.hideShadow != currentFrame.hideShadow
            || next.dockedEdge != currentFrame.dockedEdge
            || abs(next.jumpLiftProgress - currentFrame.jumpLiftProgress) > 0.01 {
            currentFrame = next
            needsDisplay = true
        } else {
            currentFrame = next
        }
    }

    /// Active sprite draw box anchored at bottom-center (`bounds.midX, bounds.minY`) so scaling
    /// grows smoothly upward/outward from the character's boots without resizing the host window.
    private var activeSpriteBounds: NSRect {
        guard let base = spriteBaseSize else {
            return bounds
        }
        let s = max(0.5, min(1.8, spriteRenderScale))
        let w = min(bounds.width, base.width * s)
        let h = min(bounds.height, base.height * s)
        return NSRect(
            x: bounds.midX - w * 0.5,
            y: bounds.minY,
            width: w,
            height: h
        )
    }

    /// Tight interactive hit rectangle inside the sprite cell (avoids dead transparent corners,
    /// and shrinks to the peeking half when docked flush against a screen edge).
    var interactiveHitRect: NSRect {
        let box = activeSpriteBounds
        switch currentFrame.dockedEdge {
        case .right:
            return NSRect(
                x: box.minX + box.width * 0.42,
                y: box.minY + box.height * 0.03,
                width: box.width * 0.58,
                height: box.height * 0.94
            )
        case .left:
            return NSRect(
                x: box.minX,
                y: box.minY + box.height * 0.03,
                width: box.width * 0.58,
                height: box.height * 0.94
            )
        case .none:
            return box.insetBy(dx: box.width * 0.14, dy: box.height * 0.04)
        }
    }

    /// Head/eye center in view coordinates for accurate 16-direction cursor gaze.
    var headCenterInView: NSPoint {
        let box = activeSpriteBounds
        return NSPoint(x: box.midX, y: box.minY + box.height * 0.62)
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

    private func cachedCell(atlasSlot: PetAtlasSlot, row: Int, column: Int) -> CGImage? {
        if atlasSlot == .extra, let extraAtlas = extraAtlasImage, extraTotalRows > 0 {
            let clampedRow = max(0, min(extraTotalRows - 1, row))
            let clampedCol = max(0, min(PetSpriteGrid.columns - 1, column))
            let key = clampedRow * 16 + clampedCol
            if let existing = extraCellCache[key] {
                return existing
            }
            let rect = PetSpriteGrid.cropRect(
                row: clampedRow,
                column: clampedCol,
                imageWidth: extraAtlasWidth,
                imageHeight: extraAtlasHeight,
                totalRows: extraTotalRows
            )
            guard let cropped = extraAtlas.cropping(to: rect) else { return nil }
            extraCellCache[key] = cropped
            return cropped
        }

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
        let hitRect = interactiveHitRect
        let hitPath = CGPath(
            roundedRect: hitRect,
            cornerWidth: min(hitRect.width * 0.34, hitRect.height * 0.34),
            cornerHeight: min(hitRect.width * 0.34, hitRect.height * 0.34),
            transform: nil
        )
        ctx.setFillColor(NSColor.white.withAlphaComponent(0.004).cgColor)
        ctx.addPath(hitPath)
        ctx.fillPath()

        let box = activeSpriteBounds

        // 2. Soft grounded contact shadow / drop-target welcome glow / center-stage spotlight beneath her boots
        //    (suppressed when clinging vertically to a screen edge, unless drop-targeted).
        let lift = max(0, min(1, currentFrame.jumpLiftProgress))
        let dragBoost: CGFloat = isDraggingVisual ? 0.35 : 0.0
        let shadowScale = max(0.55, 1.0 - lift * 0.34 - dragBoost * 0.12)
        let shadowW = box.width * 0.48 * shadowScale
        let shadowH = max(5.0, box.height * 0.075 * shadowScale)
        let shadowCenterX: CGFloat
        switch currentFrame.dockedEdge {
        case .right: shadowCenterX = box.minX + box.width * 0.72
        case .left: shadowCenterX = box.minX + box.width * 0.28
        case .none: shadowCenterX = box.midX
        }
        let shadowRect = CGRect(
            x: shadowCenterX - shadowW * 0.5,
            y: box.minY + 2.0,
            width: shadowW,
            height: shadowH
        )

        if centerStageSpotlightAlpha > 0.01 && currentFrame.dockedEdge == .none {
            let glowAlpha = max(0, min(1, centerStageSpotlightAlpha)) * (1.0 - lift * 0.45)
            let outerGlow = shadowRect.insetBy(dx: -box.width * 0.14, dy: -4.0)
            ctx.setFillColor(centerStageSpotlightColor.withAlphaComponent(0.16 * glowAlpha).cgColor)
            ctx.fillEllipse(in: outerGlow)
            let innerGlow = shadowRect.insetBy(dx: -box.width * 0.05, dy: -1.5)
            ctx.setFillColor(centerStageSpotlightColor.withAlphaComponent(0.24 * glowAlpha).cgColor)
            ctx.fillEllipse(in: innerGlow)
        }

        if isDropTargeted {
            let haloRect = shadowRect.insetBy(dx: -8, dy: -3)
            ctx.setFillColor(NSColor.systemTeal.withAlphaComponent(0.30).cgColor)
            ctx.fillEllipse(in: haloRect)
            ctx.setStrokeColor(NSColor.systemTeal.withAlphaComponent(0.85).cgColor)
            ctx.setLineWidth(1.5)
            ctx.strokeEllipse(in: haloRect)
        } else if !currentFrame.hideShadow {
            let baseAlpha: CGFloat = isDraggingVisual ? 0.12 : (isHoveredVisual ? 0.21 : 0.16)
            let shadowAlpha = baseAlpha * (1.0 - lift * 0.45)
            ctx.setFillColor(NSColor.black.withAlphaComponent(shadowAlpha).cgColor)
            ctx.fillEllipse(in: shadowRect)
        }

        // 3. Draw crisp Retina sprite cell (from base or extra-actions atlas)
        guard let cell = cachedCell(
            atlasSlot: currentFrame.atlasSlot,
            row: currentFrame.row,
            column: currentFrame.column
        ) else {
            // Minimal graceful fallback badge if no spritesheet is available
            let fallbackRect = box.insetBy(dx: box.width * 0.22, dy: box.height * 0.22)
            ctx.setFillColor(NSColor.systemPink.withAlphaComponent(0.22).cgColor)
            ctx.fillEllipse(in: fallbackRect)
            return
        }

        let isEdgeClinging = currentFrame.dockedEdge != .none
        let drawOffsetY: CGFloat = isDraggingVisual ? 3.0 : 0.0
        let bottomPad: CGFloat = isEdgeClinging ? 0.0 : 3.0
        let spriteRect = CGRect(
            x: box.minX,
            y: box.minY + bottomPad + drawOffsetY,
            width: box.width,
            height: max(1, box.height - bottomPad)
        )
        ctx.interpolationQuality = .high
        ctx.setShouldAntialias(true)
        ctx.draw(cell, in: spriteRect)
    }
}
