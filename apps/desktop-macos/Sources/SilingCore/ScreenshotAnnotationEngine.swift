import AppKit
import CoreGraphics
import CoreImage
import Foundation

// MARK: - Annotation Models

public enum AnnotationToolKind: String, Codable, Equatable, Sendable {
    case none
    case rectangle
    case ellipse
    case arrow
    case line
    case pen
    case highlighter
    case mosaic
    case blur
    case text
    case eraser

    public var isDrawingTool: Bool {
        self != .none
    }

    public var usesColor: Bool {
        switch self {
        case .rectangle, .ellipse, .arrow, .line, .pen, .highlighter, .text:
            return true
        case .none, .mosaic, .blur, .eraser:
            return false
        }
    }

    public var usesStrokeWidth: Bool {
        switch self {
        case .rectangle, .ellipse, .arrow, .line, .pen, .highlighter, .mosaic, .blur, .text:
            return true
        case .none, .eraser:
            return false
        }
    }
}

public enum MosaicStyle: String, Codable, Equatable, Sendable {
    case pixelate
    case blur
}

public struct AnnotationColor: Equatable, Sendable {
    public let r: CGFloat
    public let g: CGFloat
    public let b: CGFloat
    public let a: CGFloat
    public let name: String

    public init(r: CGFloat, g: CGFloat, b: CGFloat, a: CGFloat = 1.0, name: String = "") {
        self.r = r
        self.g = g
        self.b = b
        self.a = a
        self.name = name
    }

    public var nsColor: NSColor {
        NSColor(srgbRed: r, green: g, blue: b, alpha: a)
    }

    public var cgColor: CGColor {
        nsColor.cgColor
    }

    public func withAlpha(_ alpha: CGFloat) -> AnnotationColor {
        AnnotationColor(r: r, g: g, b: b, a: alpha, name: name)
    }

    public var isLight: Bool {
        (0.299 * r + 0.587 * g + 0.114 * b) > 0.72
    }

    public static let crimson = AnnotationColor(r: 224.0 / 255.0, g: 36.0 / 255.0, b: 36.0 / 255.0, name: "司灵红")
    public static let orange = AnnotationColor(r: 245.0 / 255.0, g: 158.0 / 255.0, b: 11.0 / 255.0, name: "亮橙")
    public static let yellow = AnnotationColor(r: 250.0 / 255.0, g: 204.0 / 255.0, b: 21.0 / 255.0, name: "明黄")
    public static let green = AnnotationColor(r: 34.0 / 255.0, g: 197.0 / 255.0, b: 94.0 / 255.0, name: "翠绿")
    public static let sky = AnnotationColor(r: 56.0 / 255.0, g: 189.0 / 255.0, b: 248.0 / 255.0, name: "天蓝")
    public static let white = AnnotationColor(r: 1.0, g: 1.0, b: 1.0, name: "纯白")
    public static let ink = AnnotationColor(r: 17.0 / 255.0, g: 24.0 / 255.0, b: 39.0 / 255.0, name: "深黑")

    public static let palette: [AnnotationColor] = [
        .crimson, .orange, .yellow, .green, .sky, .white, .ink,
    ]
}

public enum AnnotationGeometry: Equatable, Sendable {
    case rectangle(rect: CGRect, filled: Bool)
    case ellipse(rect: CGRect, filled: Bool)
    case arrow(start: CGPoint, end: CGPoint)
    case line(start: CGPoint, end: CGPoint)
    case freehand(points: [CGPoint], isHighlighter: Bool)
    case mosaic(rect: CGRect, style: MosaicStyle, intensity: CGFloat)
    case text(origin: CGPoint, text: String, fontSize: CGFloat)
}

public struct AnnotationItem: Equatable, Sendable {
    public let id: UUID
    public var geometry: AnnotationGeometry
    public var color: AnnotationColor
    public var lineWidth: CGFloat

    public init(
        id: UUID = UUID(),
        geometry: AnnotationGeometry,
        color: AnnotationColor = .crimson,
        lineWidth: CGFloat = 3.0
    ) {
        self.id = id
        self.geometry = geometry
        self.color = color
        self.lineWidth = lineWidth
    }
}

// MARK: - Undo/Redo Store & Geometry Hit-Testing

public final class ScreenshotAnnotationStore {
    public private(set) var items: [AnnotationItem] = []
    public var activeDraft: AnnotationItem?

    private var undoStack: [[AnnotationItem]] = []
    private var redoStack: [[AnnotationItem]] = []
    private var eraserSnapshotBeforeStroke: [AnnotationItem]?
    private var didEraseInCurrentStroke = false

    public var canUndo: Bool { !undoStack.isEmpty }
    public var canRedo: Bool { !redoStack.isEmpty }
    public var isEmpty: Bool { items.isEmpty && activeDraft == nil }

    public init() {}

    public func commit(_ item: AnnotationItem) {
        guard Self.isMeaningful(item) else {
            activeDraft = nil
            return
        }
        undoStack.append(items)
        if undoStack.count > 80 {
            undoStack.removeFirst()
        }
        redoStack.removeAll()
        items.append(item)
        activeDraft = nil
    }

    public func commitActiveDraft() {
        guard let draft = activeDraft else { return }
        commit(draft)
    }

    public func cancelActiveDraft() {
        activeDraft = nil
    }

    @discardableResult
    public func undo() -> Bool {
        activeDraft = nil
        guard let previous = undoStack.popLast() else { return false }
        redoStack.append(items)
        items = previous
        return true
    }

    @discardableResult
    public func redo() -> Bool {
        activeDraft = nil
        guard let next = redoStack.popLast() else { return false }
        undoStack.append(items)
        items = next
        return true
    }

    public func clearAll() {
        activeDraft = nil
        if !items.isEmpty {
            undoStack.append(items)
            redoStack.removeAll()
            items.removeAll()
        }
    }

    public func resetForNewSession() {
        items.removeAll()
        activeDraft = nil
        undoStack.removeAll()
        redoStack.removeAll()
        eraserSnapshotBeforeStroke = nil
        didEraseInCurrentStroke = false
    }

    // MARK: - Eraser Stroke Grouping (single Undo entry per drag)

    public func beginEraserStroke() {
        eraserSnapshotBeforeStroke = items
        didEraseInCurrentStroke = false
    }

    @discardableResult
    public func eraseDuringStroke(at point: CGPoint, radius: CGFloat = 12.0) -> Bool {
        let beforeCount = items.count
        items.removeAll { item in
            Self.hitTest(item, at: point, tolerance: radius)
        }
        if items.count != beforeCount {
            didEraseInCurrentStroke = true
            return true
        }
        return false
    }

    public func endEraserStroke() {
        if didEraseInCurrentStroke, let snap = eraserSnapshotBeforeStroke {
            undoStack.append(snap)
            if undoStack.count > 80 {
                undoStack.removeFirst()
            }
            redoStack.removeAll()
        }
        eraserSnapshotBeforeStroke = nil
        didEraseInCurrentStroke = false
    }

    @discardableResult
    public func eraseOne(at point: CGPoint, radius: CGFloat = 12.0) -> Bool {
        guard let idx = items.lastIndex(where: { Self.hitTest($0, at: point, tolerance: radius) }) else {
            return false
        }
        undoStack.append(items)
        redoStack.removeAll()
        items.remove(at: idx)
        return true
    }

    public static func isMeaningful(_ item: AnnotationItem) -> Bool {
        switch item.geometry {
        case .rectangle(let rect, _), .ellipse(let rect, _), .mosaic(let rect, _, _):
            let r = rect.standardized
            return r.width >= 3 && r.height >= 3
        case .arrow(let a, let b), .line(let a, let b):
            return hypot(b.x - a.x, b.y - a.y) >= 4
        case .freehand(let pts, _):
            return pts.count >= 2
        case .text(_, let text, _):
            return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    public static func hitTest(_ item: AnnotationItem, at point: CGPoint, tolerance: CGFloat = 10.0) -> Bool {
        switch item.geometry {
        case .rectangle(let rawRect, let filled):
            let r = rawRect.standardized
            let pad = max(tolerance, item.lineWidth * 0.5 + 4)
            let outer = r.insetBy(dx: -pad, dy: -pad)
            guard outer.contains(point) else { return false }
            if filled { return true }
            let inner = r.insetBy(dx: pad, dy: pad)
            if inner.width <= 0 || inner.height <= 0 { return true }
            return !inner.contains(point)

        case .ellipse(let rawRect, let filled):
            let r = rawRect.standardized
            guard r.width > 1, r.height > 1 else { return false }
            let rx = r.width * 0.5
            let ry = r.height * 0.5
            let nx = (point.x - r.midX) / rx
            let ny = (point.y - r.midY) / ry
            let dist = sqrt(nx * nx + ny * ny)
            if filled { return dist <= 1.0 + tolerance / max(rx, ry) }
            let band = max(tolerance, item.lineWidth * 0.5 + 4) / max(10, min(rx, ry))
            return abs(dist - 1.0) <= band

        case .arrow(let start, let end), .line(let start, let end):
            let threshold = max(tolerance, item.lineWidth * 1.5 + 6)
            return distanceFromPoint(point, toSegmentStart: start, end: end) <= threshold

        case .freehand(let points, let isHighlighter):
            guard points.count >= 2 else { return false }
            let strokeW = isHighlighter ? max(14, item.lineWidth * 4.5) : item.lineWidth
            let threshold = max(tolerance, strokeW * 0.5 + 4)
            for i in 0..<(points.count - 1) {
                if distanceFromPoint(point, toSegmentStart: points[i], end: points[i + 1]) <= threshold {
                    return true
                }
            }
            return false

        case .mosaic(let rawRect, _, _):
            return rawRect.standardized.insetBy(dx: -4, dy: -4).contains(point)

        case .text(let origin, let text, let fontSize):
            let box = textBoundingRect(text: text, fontSize: fontSize, origin: origin)
            return box.insetBy(dx: -6, dy: -6).contains(point)
        }
    }

    public static func textBoundingRect(text: String, fontSize: CGFloat, origin: CGPoint) -> CGRect {
        let font = NSFont.systemFont(ofSize: max(12, fontSize), weight: .semibold)
        let attrs: [NSAttributedString.Key: Any] = [.font: font]
        let ns = text as NSString
        let size = ns.boundingRect(
            with: CGSize(width: 900, height: 900),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: attrs
        ).size
        let h = max(ceil(fontSize * 1.3), ceil(size.height) + 2)
        return CGRect(
            x: origin.x,
            y: origin.y - h,
            width: max(18, ceil(size.width) + 4),
            height: h
        )
    }

    public static func distanceFromPoint(_ p: CGPoint, toSegmentStart a: CGPoint, end b: CGPoint) -> CGFloat {
        let dx = b.x - a.x
        let dy = b.y - a.y
        let lenSq = dx * dx + dy * dy
        if lenSq <= 0.0001 {
            return hypot(p.x - a.x, p.y - a.y)
        }
        let t = max(0, min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq))
        let projX = a.x + t * dx
        let projY = a.y + t * dy
        return hypot(p.x - projX, p.y - projY)
    }
}

// MARK: - CoreGraphics / CoreImage Renderer (Live Preview + Retina Composite)

public enum ScreenshotAnnotationRenderer {
    private static let sharedCIContext = CIContext(options: [.useSoftwareRenderer: false])

    /// Builds a drag rectangle from `anchor` to `current`, optionally constrained to a 1:1 square (Shift).
    public static func constrainedRect(from anchor: CGPoint, to current: CGPoint, keepSquare: Bool) -> CGRect {
        let dx = current.x - anchor.x
        let dy = current.y - anchor.y
        if !keepSquare {
            return CGRect(
                x: min(anchor.x, current.x),
                y: min(anchor.y, current.y),
                width: abs(dx),
                height: abs(dy)
            )
        }
        let side = max(abs(dx), abs(dy))
        let endX = anchor.x + (dx >= 0 ? side : -side)
        let endY = anchor.y + (dy >= 0 ? side : -side)
        return CGRect(
            x: min(anchor.x, endX),
            y: min(anchor.y, endY),
            width: side,
            height: side
        )
    }

    /// Snaps `current` relative to `anchor` to the nearest 45-degree increment when `snapAngle` is true (Shift).
    public static func constrainedEndpoint(from anchor: CGPoint, to current: CGPoint, snapAngle: Bool) -> CGPoint {
        guard snapAngle else { return current }
        let dx = current.x - anchor.x
        let dy = current.y - anchor.y
        let dist = hypot(dx, dy)
        guard dist >= 1 else { return current }
        let angle = atan2(dy, dx)
        let step = CGFloat.pi / 4.0
        let snapped = round(angle / step) * step
        return CGPoint(
            x: anchor.x + cos(snapped) * dist,
            y: anchor.y + sin(snapped) * dist
        )
    }

    /// Builds a Snipaste-style sleek tapered filled arrow polygon from `start` to `end`.
    public static func taperedArrowPath(from start: CGPoint, to end: CGPoint, lineWidth: CGFloat) -> CGPath {
        let path = CGMutablePath()
        let dx = end.x - start.x
        let dy = end.y - start.y
        let dist = hypot(dx, dy)
        guard dist >= 2 else { return path }

        let ux = dx / dist
        let uy = dy / dist
        // Perpendicular unit vector
        let px = -uy
        let py = ux

        let headLen = min(dist * 0.45, max(15.0, lineWidth * 4.8))
        let headHalfW = min(dist * 0.32, max(7.5, lineWidth * 2.8))
        let neckHalfW = max(2.2, lineWidth * 0.92)
        let tailHalfW = max(0.85, lineWidth * 0.28)
        // Slight barb inset for crisp Snipaste silhouette
        let neckDist = max(0, dist - headLen * 0.84)
        let wingDist = max(0, dist - headLen)

        let tailL = CGPoint(x: start.x + px * tailHalfW, y: start.y + py * tailHalfW)
        let tailR = CGPoint(x: start.x - px * tailHalfW, y: start.y - py * tailHalfW)
        let neckL = CGPoint(x: start.x + ux * neckDist + px * neckHalfW, y: start.y + uy * neckDist + py * neckHalfW)
        let neckR = CGPoint(x: start.x + ux * neckDist - px * neckHalfW, y: start.y + uy * neckDist - py * neckHalfW)
        let wingL = CGPoint(x: start.x + ux * wingDist + px * headHalfW, y: start.y + uy * wingDist + py * headHalfW)
        let wingR = CGPoint(x: start.x + ux * wingDist - px * headHalfW, y: start.y + uy * wingDist - py * headHalfW)

        path.move(to: tailL)
        path.addLine(to: neckL)
        path.addLine(to: wingL)
        path.addLine(to: end)
        path.addLine(to: wingR)
        path.addLine(to: neckR)
        path.addLine(to: tailR)
        path.closeSubpath()
        return path
    }

    /// Builds a smooth quadratic-interpolated stroke path for freehand pen & highlighter.
    public static func smoothPolylinePath(points: [CGPoint]) -> CGPath {
        let path = CGMutablePath()
        guard let first = points.first else { return path }
        path.move(to: first)
        if points.count == 2 {
            path.addLine(to: points[1])
            return path
        }
        for i in 1..<(points.count - 1) {
            let curr = points[i]
            let next = points[i + 1]
            let mid = CGPoint(x: (curr.x + next.x) * 0.5, y: (curr.y + next.y) * 0.5)
            path.addQuadCurve(to: mid, control: curr)
        }
        if let last = points.last {
            path.addLine(to: last)
        }
        return path
    }

    /// Renders a pixelated or Gaussian-blurred region from `sourceImage` (full display or cropped image)
    /// into `context` at `targetRect` (in AppKit bottom-left coordinates matching `imageLogicalFrame`).
    public static func drawMosaicOrBlur(
        in context: CGContext,
        targetRect: CGRect,
        style: MosaicStyle,
        intensity: CGFloat,
        sourceImage: CGImage,
        imageLogicalFrame: CGRect
    ) {
        let rect = targetRect.standardized.intersection(imageLogicalFrame)
        guard !rect.isNull, rect.width >= 2, rect.height >= 2 else { return }

        guard let pixelRect = ScreenCoordinateConverter.pixelCropRect(
            selectionAppKitRect: rect,
            displayAppKitFrame: imageLogicalFrame,
            imagePixelWidth: sourceImage.width,
            imagePixelHeight: sourceImage.height
        ), let subImage = sourceImage.cropping(to: pixelRect) else {
            return
        }

        context.saveGState()
        context.clip(to: rect)

        switch style {
        case .pixelate:
            // Pure CoreGraphics sub-millisecond pixelation: downsample into tiny cell grid, draw back with .none
            let scaleX = CGFloat(sourceImage.width) / max(1, imageLogicalFrame.width)
            let blockPx = max(6.0, round(intensity * scaleX))
            let gridW = max(1, Int(ceil(CGFloat(subImage.width) / blockPx)))
            let gridH = max(1, Int(ceil(CGFloat(subImage.height) / blockPx)))
            let cs = CGColorSpaceCreateDeviceRGB()
            if let tinyCtx = CGContext(
                data: nil,
                width: gridW,
                height: gridH,
                bitsPerComponent: 8,
                bytesPerRow: gridW * 4,
                space: cs,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
            ) {
                tinyCtx.interpolationQuality = .medium
                tinyCtx.draw(subImage, in: CGRect(x: 0, y: 0, width: gridW, height: gridH))
                if let tinyImg = tinyCtx.makeImage() {
                    context.interpolationQuality = .none
                    context.draw(tinyImg, in: rect)
                }
            }

        case .blur:
            let scaleX = CGFloat(sourceImage.width) / max(1, imageLogicalFrame.width)
            let radiusPx = max(6.0, intensity * 1.15 * scaleX)
            let ciInput = CIImage(cgImage: subImage)
            let clamped = ciInput.clampedToExtent()
            if let filter = CIFilter(name: "CIGaussianBlur") {
                filter.setValue(clamped, forKey: kCIInputImageKey)
                filter.setValue(radiusPx, forKey: kCIInputRadiusKey)
                if let output = filter.outputImage?.cropped(to: ciInput.extent),
                   let blurredCG = sharedCIContext.createCGImage(output, from: ciInput.extent) {
                    context.interpolationQuality = .high
                    context.draw(blurredCG, in: rect)
                }
            }
        }

        context.restoreGState()
    }

    /// Draws a single annotation item into `context` (bottom-left AppKit coordinate space).
    public static func draw(
        _ item: AnnotationItem,
        in context: CGContext,
        sourceImage: CGImage?,
        imageLogicalFrame: CGRect
    ) {
        context.saveGState()
        context.setAllowsAntialiasing(true)
        context.setShouldAntialias(true)

        switch item.geometry {
        case .rectangle(let rawRect, let filled):
            let r = rawRect.standardized
            guard r.width >= 1, r.height >= 1 else { break }
            let radius = min(4.0, min(r.width, r.height) * 0.12)
            let path = CGPath(roundedRect: r, cornerWidth: radius, cornerHeight: radius, transform: nil)
            if filled {
                context.setFillColor(item.color.withAlpha(0.28).cgColor)
                context.addPath(path)
                context.fillPath()
            }
            context.setStrokeColor(item.color.cgColor)
            context.setLineWidth(item.lineWidth)
            context.setLineJoin(.round)
            context.addPath(path)
            context.strokePath()

        case .ellipse(let rawRect, let filled):
            let r = rawRect.standardized
            guard r.width >= 1, r.height >= 1 else { break }
            if filled {
                context.setFillColor(item.color.withAlpha(0.28).cgColor)
                context.fillEllipse(in: r)
            }
            context.setStrokeColor(item.color.cgColor)
            context.setLineWidth(item.lineWidth)
            context.strokeEllipse(in: r)

        case .arrow(let start, let end):
            let arrowPath = taperedArrowPath(from: start, to: end, lineWidth: item.lineWidth)
            context.setShadow(
                offset: CGSize(width: 0, height: -1),
                blur: 3.0,
                color: NSColor.black.withAlphaComponent(0.32).cgColor
            )
            context.setFillColor(item.color.cgColor)
            context.addPath(arrowPath)
            context.fillPath()

        case .line(let start, let end):
            context.setStrokeColor(item.color.cgColor)
            context.setLineWidth(item.lineWidth)
            context.setLineCap(.round)
            context.move(to: start)
            context.addLine(to: end)
            context.strokePath()

        case .freehand(let points, let isHighlighter):
            guard points.count >= 2 else { break }
            let path = smoothPolylinePath(points: points)
            if isHighlighter {
                context.setStrokeColor(item.color.withAlpha(0.38).cgColor)
                context.setLineWidth(max(14.0, item.lineWidth * 4.5))
                context.setLineCap(.round)
                context.setLineJoin(.round)
            } else {
                context.setStrokeColor(item.color.cgColor)
                context.setLineWidth(item.lineWidth)
                context.setLineCap(.round)
                context.setLineJoin(.round)
            }
            context.addPath(path)
            context.strokePath()

        case .mosaic(let rect, let style, let intensity):
            if let sourceImage {
                drawMosaicOrBlur(
                    in: context,
                    targetRect: rect,
                    style: style,
                    intensity: intensity,
                    sourceImage: sourceImage,
                    imageLogicalFrame: imageLogicalFrame
                )
            }

        case .text(let origin, let text, let fontSize):
            let clean = text.trimmingCharacters(in: .newlines)
            guard !clean.isEmpty else { break }
            let font = NSFont.systemFont(ofSize: max(12, fontSize), weight: .semibold)
            let shadow = NSShadow()
            shadow.shadowOffset = NSSize(width: 0, height: 1)
            shadow.shadowBlurRadius = 2.5
            shadow.shadowColor = item.color.isLight
                ? NSColor.black.withAlphaComponent(0.65)
                : NSColor.white.withAlphaComponent(0.45)

            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: item.color.nsColor,
                .shadow: shadow,
            ]
            let box = ScreenshotAnnotationStore.textBoundingRect(text: clean, fontSize: fontSize, origin: origin)
            // Flip locally around box top-left (box.minX, box.maxY) so NSString drawing flows cleanly downward
            // and aligns 1:1 with the inline NSTextView editor in both live preview and Retina compositing.
            context.saveGState()
            context.translateBy(x: box.minX, y: box.maxY)
            context.scaleBy(x: 1, y: -1)
            NSGraphicsContext.saveGraphicsState()
            let nsCtx = NSGraphicsContext(cgContext: context, flipped: true)
            NSGraphicsContext.current = nsCtx
            (clean as NSString).draw(
                with: CGRect(origin: .zero, size: box.size),
                options: [.usesLineFragmentOrigin, .usesFontLeading],
                attributes: attrs
            )
            NSGraphicsContext.restoreGraphicsState()
            context.restoreGState()
        }

        context.restoreGState()
    }

    /// Composites all committed annotations at full Retina resolution onto `croppedImage`.
    /// Returns `croppedImage` untouched in 0ms if `annotations` is empty.
    public static func composite(
        croppedImage: CGImage,
        selectionLocalRect: CGRect,
        annotations: [AnnotationItem]
    ) -> CGImage {
        guard !annotations.isEmpty,
              selectionLocalRect.width >= 1,
              selectionLocalRect.height >= 1 else {
            return croppedImage
        }

        let pxW = croppedImage.width
        let pxH = croppedImage.height
        let cs = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: pxW,
            height: pxH,
            bitsPerComponent: 8,
            bytesPerRow: pxW * 4,
            space: cs,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
        ) else {
            return croppedImage
        }

        ctx.interpolationQuality = .high
        ctx.draw(croppedImage, in: CGRect(x: 0, y: 0, width: pxW, height: pxH))

        let scaleX = CGFloat(pxW) / selectionLocalRect.width
        let scaleY = CGFloat(pxH) / selectionLocalRect.height

        ctx.saveGState()
        ctx.scaleBy(x: scaleX, y: scaleY)
        ctx.translateBy(x: -selectionLocalRect.minX, y: -selectionLocalRect.minY)

        for item in annotations {
            draw(
                item,
                in: ctx,
                sourceImage: croppedImage,
                imageLogicalFrame: selectionLocalRect
            )
        }
        ctx.restoreGState()

        return ctx.makeImage() ?? croppedImage
    }
}
