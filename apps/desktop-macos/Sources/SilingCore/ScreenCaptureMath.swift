import AppKit
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

// MARK: - Coordinate Conversion (Multi-Monitor Safe)

/// Pure coordinate conversion helpers between AppKit (bottom-left origin, Y up)
/// and CoreGraphics / Accessibility (top-left origin of primary display, Y down).
public enum ScreenCoordinateConverter {
    /// Converts a point from AppKit global coordinates to CoreGraphics / AX top-left coordinates.
    public static func appKitToCGPoint(_ point: CGPoint, primaryScreenHeight: CGFloat) -> CGPoint {
        CGPoint(x: point.x, y: primaryScreenHeight - point.y)
    }

    /// Converts a rect from CoreGraphics / AX top-left coordinates to AppKit global coordinates.
    public static func cgToAppKitRect(_ rect: CGRect, primaryScreenHeight: CGFloat) -> CGRect {
        CGRect(
            x: rect.origin.x,
            y: primaryScreenHeight - rect.origin.y - rect.size.height,
            width: rect.size.width,
            height: rect.size.height
        )
    }

    /// Converts an AppKit global rect to CoreGraphics / AX top-left coordinates.
    public static func appKitToCGRect(_ rect: CGRect, primaryScreenHeight: CGFloat) -> CGRect {
        CGRect(
            x: rect.origin.x,
            y: primaryScreenHeight - rect.origin.y - rect.size.height,
            width: rect.size.width,
            height: rect.size.height
        )
    }

    /// Computes the pixel crop rectangle inside a top-left-origin `CGImage` captured for `displayFrame`
    /// (expressed in AppKit global coordinates) given a selection rect in AppKit global coordinates.
    public static func pixelCropRect(
        selectionAppKitRect: CGRect,
        displayAppKitFrame: CGRect,
        imagePixelWidth: Int,
        imagePixelHeight: Int
    ) -> CGRect? {
        guard displayAppKitFrame.width > 0,
              displayAppKitFrame.height > 0,
              imagePixelWidth > 0,
              imagePixelHeight > 0 else {
            return nil
        }

        let clipped = selectionAppKitRect.standardized.intersection(displayAppKitFrame)
        guard !clipped.isNull, clipped.width >= 1, clipped.height >= 1 else {
            return nil
        }

        let scaleX = CGFloat(imagePixelWidth) / displayAppKitFrame.width
        let scaleY = CGFloat(imagePixelHeight) / displayAppKitFrame.height

        let localX = clipped.minX - displayAppKitFrame.minX
        let localTopY = displayAppKitFrame.maxY - clipped.maxY

        let pxX = max(0, min(CGFloat(imagePixelWidth - 1), floor(localX * scaleX)))
        let pxY = max(0, min(CGFloat(imagePixelHeight - 1), floor(localTopY * scaleY)))
        let pxW = max(1, min(CGFloat(imagePixelWidth) - pxX, ceil(clipped.width * scaleX)))
        let pxH = max(1, min(CGFloat(imagePixelHeight) - pxY, ceil(clipped.height * scaleY)))

        return CGRect(x: pxX, y: pxY, width: pxW, height: pxH)
    }

    /// Converts a normalized Vision bounding box (bottom-left origin, 0...1) into AppKit global coordinates
    /// for a display frame.
    public static func visionNormalizedRectToAppKit(
        _ normalizedRect: CGRect,
        displayAppKitFrame: CGRect
    ) -> CGRect {
        CGRect(
            x: displayAppKitFrame.minX + normalizedRect.origin.x * displayAppKitFrame.width,
            y: displayAppKitFrame.minY + normalizedRect.origin.y * displayAppKitFrame.height,
            width: normalizedRect.size.width * displayAppKitFrame.width,
            height: normalizedRect.size.height * displayAppKitFrame.height
        )
    }
}

// MARK: - Auto-Detected Snap Box Models & Resolver

public enum SnapBoxSource: String, Codable, Equatable, Sendable {
    case axElement
    case pixelEdge
    case visionRect
    case window
}

public struct SnapBoxCandidate: Equatable, Sendable {
    public let rect: CGRect // AppKit global coordinates
    public let source: SnapBoxSource
    public let label: String
    public let ownerName: String
    public let ownerPID: pid_t
    public let windowNumber: Int

    public init(
        rect: CGRect,
        source: SnapBoxSource,
        label: String = "",
        ownerName: String = "",
        ownerPID: pid_t = 0,
        windowNumber: Int = 0
    ) {
        self.rect = rect.standardized
        self.source = source
        self.label = label
        self.ownerName = ownerName
        self.ownerPID = ownerPID
        self.windowNumber = windowNumber
    }

    public var area: CGFloat {
        rect.width * rect.height
    }
}

/// Pure, fast geometry resolver for auto-detecting windows, AX UI elements, and Vision figure boxes.
public enum SnapBoxResolver {
    public static let minBoxDimension: CGFloat = 12
    public static let dedupTolerance: CGFloat = 4.0

    public static func nearlyEqual(_ a: CGRect, _ b: CGRect, tolerance: CGFloat = dedupTolerance) -> Bool {
        abs(a.minX - b.minX) <= tolerance &&
        abs(a.minY - b.minY) <= tolerance &&
        abs(a.width - b.width) <= tolerance &&
        abs(a.height - b.height) <= tolerance
    }

    public static func iou(_ a: CGRect, _ b: CGRect) -> CGFloat {
        let inter = a.intersection(b)
        guard !inter.isNull, inter.width > 0, inter.height > 0 else { return 0 }
        let interArea = inter.width * inter.height
        let unionArea = a.width * a.height + b.width * b.height - interArea
        guard unionArea > 0 else { return 0 }
        return interArea / unionArea
    }

    /// Merges AX UI element rects, pixel-edge boxes, Vision contour/figure rects, and the enclosing window rect
    /// at `point` into a clean, deduplicated hierarchy ordered from **smallest (innermost) to largest (window)**.
    public static func buildHierarchy(
        at point: CGPoint,
        displayFrame: CGRect,
        windowCandidate: SnapBoxCandidate?,
        axCandidates: [SnapBoxCandidate],
        visionCandidates: [SnapBoxCandidate],
        edgeCandidates: [SnapBoxCandidate] = []
    ) -> [SnapBoxCandidate] {
        let clipFrame = windowCandidate?.rect.intersection(displayFrame) ?? displayFrame
        var pool: [SnapBoxCandidate] = []

        func consider(_ raw: SnapBoxCandidate, clampToWindow: Bool) {
            let bounds = clampToWindow ? clipFrame : displayFrame
            let clipped = raw.rect.intersection(bounds)
            guard !clipped.isNull,
                  clipped.width >= minBoxDimension,
                  clipped.height >= minBoxDimension,
                  clipped.contains(point) else {
                return
            }
            let normalized = SnapBoxCandidate(
                rect: clipped.integral,
                source: raw.source,
                label: raw.label,
                ownerName: raw.ownerName.isEmpty ? (windowCandidate?.ownerName ?? "") : raw.ownerName,
                ownerPID: raw.ownerPID != 0 ? raw.ownerPID : (windowCandidate?.ownerPID ?? 0),
                windowNumber: raw.windowNumber != 0 ? raw.windowNumber : (windowCandidate?.windowNumber ?? 0)
            )
            pool.append(normalized)
        }

        for item in axCandidates {
            consider(item, clampToWindow: true)
        }
        for item in edgeCandidates {
            consider(item, clampToWindow: true)
        }
        for item in visionCandidates {
            consider(item, clampToWindow: true)
        }
        if let win = windowCandidate {
            consider(win, clampToWindow: false)
        }

        // Sort innermost (smallest area) first; prefer AX > PixelEdge > Vision > Window when areas tie.
        func sourceRank(_ s: SnapBoxSource) -> Int {
            switch s {
            case .axElement: return 0
            case .pixelEdge: return 1
            case .visionRect: return 2
            case .window: return 3
            }
        }

        pool.sort { lhs, rhs in
            if abs(lhs.area - rhs.area) > 64 {
                return lhs.area < rhs.area
            }
            return sourceRank(lhs.source) < sourceRank(rhs.source)
        }

        var deduped: [SnapBoxCandidate] = []
        for item in pool {
            if let existingIdx = deduped.firstIndex(where: {
                nearlyEqual($0.rect, item.rect, tolerance: 5.5) || iou($0.rect, item.rect) >= 0.90
            }) {
                // Keep the higher-authority source (e.g. AX element over noisy visual contour)
                if sourceRank(item.source) < sourceRank(deduped[existingIdx].source) {
                    deduped[existingIdx] = item
                }
            } else {
                deduped.append(item)
            }
        }

        // Always keep full display as the final fallback level when cycling outward
        if !deduped.contains(where: { nearlyEqual($0.rect, displayFrame, tolerance: 6.0) }) {
            deduped.append(
                SnapBoxCandidate(
                    rect: displayFrame.integral,
                    source: .window,
                    label: "整个屏幕",
                    ownerName: "屏幕"
                )
            )
        }
        return deduped
    }

    /// Picks the smartest default initial box in a hierarchy: skips tiny sub-24pt micro-fragments
    /// when a meaningful UI card/panel/window exists, while keeping micro-elements reachable via Shift+Tab / scroll.
    public static func defaultDepthIndex(in hierarchy: [SnapBoxCandidate]) -> Int {
        guard hierarchy.count > 1 else { return 0 }
        for (idx, item) in hierarchy.enumerated() {
            if item.rect.width >= 24 && item.rect.height >= 20 {
                return idx
            }
        }
        return 0
    }

    /// Finds the topmost visible window in z-order containing `point`.
    public static func topmostWindow(at point: CGPoint, in zOrderedWindows: [SnapBoxCandidate]) -> SnapBoxCandidate? {
        zOrderedWindows.first { $0.rect.contains(point) }
    }

    /// Cycles the preferred depth index safely within a hierarchy.
    public static func cycledDepthIndex(current: Int, delta: Int, count: Int) -> Int {
        guard count > 0 else { return 0 }
        let next = (current + delta) % count
        return next >= 0 ? next : next + count
    }
}

// MARK: - Pinned Image Geometry Helpers

public enum PinnedImageGeometry {
    public static let minScale: CGFloat = 0.20
    public static let maxScale: CGFloat = 4.00
    public static let minOpacity: CGFloat = 0.20
    public static let maxOpacity: CGFloat = 1.00
    public static let minWindowEdge: CGFloat = 36.0

    public static func clampScale(_ scale: CGFloat) -> CGFloat {
        min(maxScale, max(minScale, scale))
    }

    public static func clampOpacity(_ opacity: CGFloat) -> CGFloat {
        min(maxOpacity, max(minOpacity, opacity))
    }

    /// Computes a new window frame scaled to `nextScale` relative to `baseSize`, keeping `anchorPoint`
    /// (in screen coordinates) visually stationary.
    public static func scaledFrame(
        currentFrame: CGRect,
        baseSize: CGSize,
        nextScale: CGFloat,
        anchorPoint: CGPoint? = nil
    ) -> CGRect {
        let clampedScale = clampScale(nextScale)
        let newW = max(minWindowEdge, round(baseSize.width * clampedScale))
        let newH = max(minWindowEdge, round(baseSize.height * clampedScale))

        let anchor = anchorPoint ?? CGPoint(x: currentFrame.midX, y: currentFrame.midY)
        let relX = currentFrame.width > 0 ? (anchor.x - currentFrame.minX) / currentFrame.width : 0.5
        let relY = currentFrame.height > 0 ? (anchor.y - currentFrame.minY) / currentFrame.height : 0.5
        let clampedRelX = min(1.0, max(0.0, relX))
        let clampedRelY = min(1.0, max(0.0, relY))

        let newX = round(anchor.x - newW * clampedRelX)
        let newY = round(anchor.y - newH * clampedRelY)
        return CGRect(x: newX, y: newY, width: newW, height: newH)
    }

    /// Places a newly pinned clipboard image centered around `cursorPoint`, fitted cleanly into `visibleFrame`.
    public static func initialFrameForImageSize(
        _ logicalSize: CGSize,
        near cursorPoint: CGPoint,
        in visibleFrame: CGRect
    ) -> (frame: CGRect, scale: CGFloat) {
        let maxW = max(240, visibleFrame.width * 0.78)
        let maxH = max(200, visibleFrame.height * 0.78)
        let w = max(minWindowEdge, logicalSize.width)
        let h = max(minWindowEdge, logicalSize.height)
        let fitScale = min(1.0, min(maxW / w, maxH / h))
        let finalW = max(minWindowEdge, round(w * fitScale))
        let finalH = max(minWindowEdge, round(h * fitScale))

        var x = round(cursorPoint.x - finalW / 2.0)
        var y = round(cursorPoint.y - finalH / 2.0)
        x = max(visibleFrame.minX + 12, min(x, visibleFrame.maxX - finalW - 12))
        y = max(visibleFrame.minY + 12, min(y, visibleFrame.maxY - finalH - 12))
        return (CGRect(x: x, y: y, width: finalW, height: finalH), clampScale(fitScale))
    }
}

// MARK: - Fast PNG Encoding & Staging

public enum ScreenshotStaging {
    /// Encodes a `CGImage` to PNG data using ImageIO (fast, lossless, no NSBitmapImageRep overhead).
    public static func encodePNG(_ image: CGImage) -> Data? {
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            data as CFMutableData,
            UTType.png.identifier as CFString,
            1,
            nil
        ) else {
            return nil
        }
        CGImageDestinationAddImage(dest, image, nil)
        guard CGImageDestinationFinalize(dest) else {
            return nil
        }
        return data as Data
    }

    /// Returns the screenshots staging directory inside `libraryRoot/data/runtime/screenshots`.
    public static func screenshotsDirectory(libraryRoot: String) -> URL {
        URL(fileURLWithPath: libraryRoot, isDirectory: true)
            .appendingPathComponent("data/runtime/screenshots", isDirectory: true)
    }

    /// Saves a screenshot PNG atomically into the runtime staging directory with `0o600` permissions
    /// and prunes old staging files to keep disk usage bounded.
    public static func saveStagedPNG(
        _ pngData: Data,
        libraryRoot: String,
        prefix: String = "screenshot",
        maxFiles: Int = 80
    ) throws -> URL {
        let dir = screenshotsDirectory(libraryRoot: libraryRoot)
        let fm = FileManager.default
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)

        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        let stamp = formatter.string(from: Date())
        let shortId = String(UUID().uuidString.prefix(6)).lowercased()
        let safePrefix = prefix.replacingOccurrences(of: #"[^A-Za-z0-9_-]+"#, with: "-", options: .regularExpression)
        let fileName = "\(safePrefix.isEmpty ? "screenshot" : safePrefix)-\(stamp)-\(shortId).png"
        let dest = dir.appendingPathComponent(fileName)
        try pngData.write(to: dest, options: .atomic)
        try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: dest.path)

        pruneStagedFiles(in: dir, maxFiles: maxFiles)
        return dest
    }

    public static func pruneStagedFiles(in dir: URL, maxFiles: Int = 80) {
        let fm = FileManager.default
        guard let entries = try? fm.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else {
            return
        }
        let pngs = entries.filter { $0.pathExtension.lowercased() == "png" }
        guard pngs.count > maxFiles else { return }
        let sorted = pngs.sorted { lhs, rhs in
            let lDate = (try? lhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            let rDate = (try? rhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return lDate > rDate
        }
        for stale in sorted.dropFirst(maxFiles) {
            try? fm.removeItem(at: stale)
        }
    }

    /// Formats a `CGImage` pixel at `(x, y)` into an uppercase `#RRGGBB` hex string for the screenshot loupe.
    public static func sampleHexColor(in image: CGImage, pixelX: Int, pixelY: Int) -> String? {
        guard pixelX >= 0, pixelY >= 0, pixelX < image.width, pixelY < image.height else {
            return nil
        }
        var pixel: [UInt8] = [0, 0, 0, 0]
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: &pixel,
            width: 1,
            height: 1,
            bitsPerComponent: 8,
            bytesPerRow: 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
        ) else {
            return nil
        }
        ctx.interpolationQuality = .none
        let cropRect = CGRect(x: pixelX, y: pixelY, width: 1, height: 1)
        guard let sub = image.cropping(to: cropRect) else { return nil }
        ctx.draw(sub, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        return String(format: "#%02X%02X%02X", pixel[0], pixel[1], pixel[2])
    }
}

// MARK: - Pure-Swift Fast Pixel-Edge UI & Card Box Detector (Shottr / eSearch Inspired)

/// Detects axis-aligned UI cards, dark/light panels, embedded images, tables, modals, and buttons
/// directly from a frozen display `CGImage` in ~3-6ms without requiring Accessibility permissions.
public enum VisualEdgeBoxDetector {
    private struct EdgeSeg {
        var coord: Int  // y for horizontal, x for vertical
        var start: Int
        var end: Int
        var length: Int { end - start + 1 }
    }

    public static func detectBoxes(
        in cgImage: CGImage,
        displayFrame: CGRect,
        maxDimension: Int = 640
    ) -> [SnapBoxCandidate] {
        guard cgImage.width >= 32, cgImage.height >= 32,
              displayFrame.width >= 32, displayFrame.height >= 32 else {
            return []
        }

        let aspect = Double(cgImage.width) / Double(cgImage.height)
        let w: Int
        let h: Int
        if cgImage.width >= cgImage.height {
            w = min(maxDimension, cgImage.width)
            h = max(16, Int(round(Double(w) / aspect)))
        } else {
            h = min(maxDimension, cgImage.height)
            w = max(16, Int(round(Double(h) * aspect)))
        }

        var rgba = [UInt8](repeating: 0, count: w * h * 4)
        let cs = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: &rgba,
            width: w,
            height: h,
            bitsPerComponent: 8,
            bytesPerRow: w * 4,
            space: cs,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
        ) else {
            return []
        }
        // Standard top-left bitmap row order: y=0 is top of image (draw directly without flipping;
        // CoreGraphics draws cgImage right-side-up in bitmap memory so row 0 in memory is TOP of display!)
        ctx.interpolationQuality = .low
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: w, height: h))

        // Compute directional RGB max-channel edge flags (detects both dark-mode & colored borders)
        let edgeThreshold = 14
        var hEdge = [UInt8](repeating: 0, count: w * h) // strong vertical gradient -> horizontal border line
        var vEdge = [UInt8](repeating: 0, count: w * h) // strong horizontal gradient -> vertical border line

        rgba.withUnsafeBufferPointer { buf in
            let ptr = buf.baseAddress!
            for y in 1..<(h - 1) {
                let rowOff = y * w
                let upOff = (y - 1) * w
                let dnOff = (y + 1) * w
                for x in 1..<(w - 1) {
                    let iUp = (upOff + x) * 4
                    let iDn = (dnOff + x) * 4
                    let drY = abs(Int(ptr[iDn]) - Int(ptr[iUp]))
                    let dgY = abs(Int(ptr[iDn + 1]) - Int(ptr[iUp + 1]))
                    let dbY = abs(Int(ptr[iDn + 2]) - Int(ptr[iUp + 2]))
                    if max(drY, max(dgY, dbY)) >= edgeThreshold {
                        hEdge[rowOff + x] = 1
                    }

                    let iLt = (rowOff + x - 1) * 4
                    let iRt = (rowOff + x + 1) * 4
                    let drX = abs(Int(ptr[iRt]) - Int(ptr[iLt]))
                    let dgX = abs(Int(ptr[iRt + 1]) - Int(ptr[iLt + 1]))
                    let dbX = abs(Int(ptr[iRt + 2]) - Int(ptr[iLt + 2]))
                    if max(drX, max(dgX, dbX)) >= edgeThreshold {
                        vEdge[rowOff + x] = 1
                    }
                }
            }
        }

        let minRunW = max(12, w / 42)
        let minRunH = max(10, h / 38)

        // Extract horizontal edge segments with 2px gap bridging (for anti-aliasing / thin ticks)
        var rawH: [EdgeSeg] = []
        rawH.reserveCapacity(512)
        for y in 1..<(h - 1) {
            let row = y * w
            var x = 1
            while x < w - 1 {
                if hEdge[row + x] == 0 {
                    x += 1
                    continue
                }
                let start = x
                var lastOn = x
                var gap = 0
                x += 1
                while x < w - 1 {
                    if hEdge[row + x] != 0 {
                        lastOn = x
                        gap = 0
                    } else {
                        gap += 1
                        if gap > 2 { break }
                    }
                    x += 1
                }
                if lastOn - start + 1 >= minRunW {
                    rawH.append(EdgeSeg(coord: y, start: start, end: lastOn))
                }
            }
        }

        // Extract vertical edge segments
        var rawV: [EdgeSeg] = []
        rawV.reserveCapacity(512)
        for x in 1..<(w - 1) {
            var y = 1
            while y < h - 1 {
                if vEdge[y * w + x] == 0 {
                    y += 1
                    continue
                }
                let start = y
                var lastOn = y
                var gap = 0
                y += 1
                while y < h - 1 {
                    if vEdge[y * w + x] != 0 {
                        lastOn = y
                        gap = 0
                    } else {
                        gap += 1
                        if gap > 2 { break }
                    }
                    y += 1
                }
                if lastOn - start + 1 >= minRunH {
                    rawV.append(EdgeSeg(coord: x, start: start, end: lastOn))
                }
            }
        }

        // Merge 1-2px thick adjacent parallel runs into single crisp lines
        func mergeAdjacent(_ segs: [EdgeSeg], maxKeep: Int) -> [EdgeSeg] {
            var merged: [EdgeSeg] = []
            merged.reserveCapacity(min(segs.count, maxKeep * 2))
            for seg in segs {
                if let idx = merged.lastIndex(where: {
                    abs($0.coord - seg.coord) <= 2 &&
                    abs($0.start - seg.start) <= 5 &&
                    abs($0.end - seg.end) <= 5
                }) {
                    if seg.length > merged[idx].length {
                        merged[idx] = seg
                    }
                } else {
                    merged.append(seg)
                }
            }
            if merged.count > maxKeep {
                merged.sort { $0.length > $1.length }
                merged.removeSubrange(maxKeep...)
            }
            merged.sort { $0.coord < $1.coord }
            return merged
        }

        let hSegs = mergeAdjacent(rawH, maxKeep: 160)
        let vSegs = mergeAdjacent(rawV, maxKeep: 160)
        guard hSegs.count >= 2, vSegs.count >= 2 else { return [] }

        // 4-edge coverage verification (excludes rounded corners up to r px)
        func hasStrongHorizontalEdge(y: Int, x1: Int, x2: Int) -> Bool {
            let span = x2 - x1
            guard span >= 6 else { return false }
            let r = min(6, span / 5)
            let sx = max(1, x1 + r)
            let ex = min(w - 2, x2 - r)
            guard ex >= sx else { return false }
            var hits = 0
            let total = ex - sx + 1
            let yMin = max(1, y - 1)
            let yMax = min(h - 2, y + 1)
            for x in sx...ex {
                var ok = false
                for yy in yMin...yMax {
                    if hEdge[yy * w + x] != 0 {
                        ok = true
                        break
                    }
                }
                if ok { hits += 1 }
            }
            return Double(hits) / Double(total) >= 0.62
        }

        func hasStrongVerticalEdge(x: Int, y1: Int, y2: Int) -> Bool {
            let span = y2 - y1
            guard span >= 6 else { return false }
            let r = min(6, span / 5)
            let sy = max(1, y1 + r)
            let ey = min(h - 2, y2 - r)
            guard ey >= sy else { return false }
            var hits = 0
            let total = ey - sy + 1
            let xMin = max(1, x - 1)
            let xMax = min(w - 2, x + 1)
            for y in sy...ey {
                let row = y * w
                var ok = false
                for xx in xMin...xMax {
                    if vEdge[row + xx] != 0 {
                        ok = true
                        break
                    }
                }
                if ok { hits += 1 }
            }
            return Double(hits) / Double(total) >= 0.62
        }

        struct PixelBox {
            let x1: Int
            let y1: Int
            let x2: Int
            let y2: Int
            var area: Int { (x2 - x1) * (y2 - y1) }
        }

        var found: [PixelBox] = []
        found.reserveCapacity(128)
        let maxBoxArea = Int(Double(w * h) * 0.94)

        // Pair matching top/bottom horizontal edges whose left & right vertical edges are verified
        for i in 0..<hSegs.count {
            let top = hSegs[i]
            for j in (i + 1)..<hSegs.count {
                let bot = hSegs[j]
                let bh = bot.coord - top.coord
                if bh < minRunH { continue }
                let ox1 = max(top.start, bot.start)
                let ox2 = min(top.end, bot.end)
                let bw = ox2 - ox1
                if bw < minRunW { continue }
                // Require ends to reasonably align (or snap to a matching vertical segment)
                let endDeltaL = abs(top.start - bot.start)
                let endDeltaR = abs(top.end - bot.end)
                guard endDeltaL <= 8 && endDeltaR <= 8 else { continue }
                if bw * bh > maxBoxArea { continue }
                if hasStrongVerticalEdge(x: ox1, y1: top.coord, y2: bot.coord) &&
                   hasStrongVerticalEdge(x: ox2, y1: top.coord, y2: bot.coord) {
                    found.append(PixelBox(x1: ox1, y1: top.coord, x2: ox2, y2: bot.coord))
                    if found.count >= 240 { break }
                }
            }
            if found.count >= 240 { break }
        }

        // Also pair matching left/right vertical edges whose top & bottom horizontal edges are verified
        // (catches split-panes & sidebars whose horizontal dividers span wider than the pane!)
        for i in 0..<vSegs.count {
            let lt = vSegs[i]
            for j in (i + 1)..<vSegs.count {
                let rt = vSegs[j]
                let bw = rt.coord - lt.coord
                if bw < minRunW { continue }
                let oy1 = max(lt.start, rt.start)
                let oy2 = min(lt.end, rt.end)
                let bh = oy2 - oy1
                if bh < minRunH { continue }
                let endDeltaT = abs(lt.start - rt.start)
                let endDeltaB = abs(lt.end - rt.end)
                guard endDeltaT <= 8 && endDeltaB <= 8 else { continue }
                if bw * bh > maxBoxArea { continue }
                if hasStrongHorizontalEdge(y: oy1, x1: lt.coord, x2: rt.coord) &&
                   hasStrongHorizontalEdge(y: oy2, x1: lt.coord, x2: rt.coord) {
                    found.append(PixelBox(x1: lt.coord, y1: oy1, x2: rt.coord, y2: oy2))
                    if found.count >= 360 { break }
                }
            }
            if found.count >= 360 { break }
        }

        // Convert top-left bitmap coordinates back into AppKit global coordinates on `displayFrame`
        let scaleX = displayFrame.width / CGFloat(w)
        let scaleY = displayFrame.height / CGFloat(h)

        found.sort { $0.area < $1.area }
        var candidates: [SnapBoxCandidate] = []
        candidates.reserveCapacity(min(80, found.count))

        for box in found {
            let lx = CGFloat(box.x1) * scaleX
            let lw = CGFloat(box.x2 - box.x1) * scaleX
            let lh = CGFloat(box.y2 - box.y1) * scaleY
            // Flip from top-left bitmap Y to AppKit bottom-left Y
            let ly = displayFrame.height - CGFloat(box.y2) * scaleY
            let appKitRect = CGRect(
                x: displayFrame.minX + lx,
                y: displayFrame.minY + ly,
                width: lw,
                height: lh
            ).integral

            guard appKitRect.width >= 22, appKitRect.height >= 18 else { continue }
            if candidates.contains(where: {
                SnapBoxResolver.nearlyEqual($0.rect, appKitRect, tolerance: 6.0) ||
                SnapBoxResolver.iou($0.rect, appKitRect) >= 0.88
            }) {
                continue
            }
            candidates.append(
                SnapBoxCandidate(
                    rect: appKitRect,
                    source: .pixelEdge,
                    label: "画面区块"
                )
            )
            if candidates.count >= 80 { break }
        }
        return candidates
    }
}

// MARK: - Clipboard Text -> Snipaste-Style Retina Pinned Card Renderer

public enum PinnedTextCardRenderer {
    public static func render(
        text: String,
        backingScale: CGFloat = 2.0,
        maxLogicalWidth: CGFloat = 520.0,
        maxLogicalHeight: CGFloat = 620.0
    ) -> (cgImage: CGImage, logicalSize: CGSize)? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let displayText: String
        if trimmed.count > 2400 {
            displayText = String(trimmed.prefix(2400)) + "\n…"
        } else {
            displayText = trimmed
        }

        let isCodeLike = looksLikeCodeOrCommand(displayText)
        let font = isCodeLike
            ? NSFont.monospacedSystemFont(ofSize: 13.0, weight: .regular)
            : NSFont.systemFont(ofSize: 14.0, weight: .regular)

        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = isCodeLike ? 3.5 : 4.5
        paragraph.lineBreakMode = .byWordWrapping

        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: NSColor(srgbRed: 0.95, green: 0.96, blue: 0.98, alpha: 1.0),
            .paragraphStyle: paragraph,
        ]

        let padX: CGFloat = 18.0
        let padY: CGFloat = 15.0
        let contentMaxW = max(160.0, maxLogicalWidth - padX * 2)
        let contentMaxH = max(80.0, maxLogicalHeight - padY * 2)

        let measured = (displayText as NSString).boundingRect(
            with: NSSize(width: contentMaxW, height: contentMaxH),
            options: [.usesLineFragmentOrigin, .usesFontLeading, .truncatesLastVisibleLine],
            attributes: attrs
        ).size

        let logicalW = max(140.0, min(maxLogicalWidth, ceil(measured.width) + padX * 2 + 4))
        let logicalH = max(52.0, min(maxLogicalHeight, ceil(measured.height) + padY * 2 + 2))
        let logicalSize = CGSize(width: logicalW, height: logicalH)

        let scale = max(1.0, backingScale)
        let pxW = max(1, Int(round(logicalW * scale)))
        let pxH = max(1, Int(round(logicalH * scale)))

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
            return nil
        }

        ctx.scaleBy(x: scale, y: scale)
        // Rich charcoal card backdrop with subtle accent left bar for effortless contrast over light & dark apps
        ctx.setFillColor(NSColor(srgbRed: 0.10, green: 0.12, blue: 0.16, alpha: 0.96).cgColor)
        ctx.fill(CGRect(origin: .zero, size: logicalSize))

        // Subtle Siling crimson accent strip on the left edge
        ctx.setFillColor(NSColor(srgbRed: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 0.90).cgColor)
        ctx.fill(CGRect(x: 0, y: 0, width: 3.5, height: logicalH))

        // Draw text using locally flipped context so multi-line text flows top-to-bottom identically
        ctx.saveGState()
        ctx.translateBy(x: padX, y: logicalH - padY)
        ctx.scaleBy(x: 1, y: -1)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: true)
        (displayText as NSString).draw(
            with: CGRect(x: 0, y: 0, width: logicalW - padX * 2, height: logicalH - padY * 2),
            options: [.usesLineFragmentOrigin, .usesFontLeading, .truncatesLastVisibleLine],
            attributes: attrs
        )
        NSGraphicsContext.restoreGraphicsState()
        ctx.restoreGState()

        guard let cgImage = ctx.makeImage() else { return nil }
        return (cgImage, logicalSize)
    }

    private static func looksLikeCodeOrCommand(_ s: String) -> Bool {
        if s.hasPrefix("http://") || s.hasPrefix("https://") || s.hasPrefix("/") || s.hasPrefix("./") {
            return true
        }
        let markers = ["func ", "const ", "let ", "import ", "def ", "class ", "return ", "=>", "sudo ", "git ", "npm ", "python3 ", "{", "}"]
        return markers.contains { s.contains($0) }
    }
}
