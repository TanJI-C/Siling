import AppKit
import CoreGraphics
import Foundation

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: generate_icon <output.iconset>\n", stderr)
    exit(2)
}

let iconsetURL = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: iconsetURL, withIntermediateDirectories: true)

func renderIcon(pixelSize: Int) -> Data? {
    let size = CGFloat(pixelSize)
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: pixelSize,
        pixelsHigh: pixelSize,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else { return nil }

    guard let nsCtx = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = nsCtx
    let ctx = nsCtx.cgContext
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.interpolationQuality = .high

    // Scale coordinate system to canonical 1024x1024
    let scale = size / 1024.0
    ctx.scaleBy(x: scale, y: scale)

    // macOS Big Sur+ squircle container (824x824 centered inside 1024x1024)
    let tileRect = CGRect(x: 100, y: 100, width: 824, height: 824)
    let tilePath = NSBezierPath(roundedRect: tileRect, xRadius: 186, yRadius: 186)

    // Soft outer drop shadow
    ctx.saveGState()
    ctx.setShadow(
        offset: CGSize(width: 0, height: -18),
        blur: 36,
        color: CGColor(red: 0.04, green: 0.07, blue: 0.18, alpha: 0.36)
    )
    NSColor(calibratedRed: 0.11, green: 0.16, blue: 0.38, alpha: 1.0).setFill()
    tilePath.fill()
    ctx.restoreGState()

    // Clip inside squircle for gradients & lighting
    ctx.saveGState()
    tilePath.addClip()

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bgColors = [
        CGColor(red: 0.09, green: 0.13, blue: 0.31, alpha: 1.0),
        CGColor(red: 0.16, green: 0.27, blue: 0.58, alpha: 1.0),
        CGColor(red: 0.24, green: 0.49, blue: 0.88, alpha: 1.0),
    ] as CFArray
    if let bgGrad = CGGradient(colorsSpace: colorSpace, colors: bgColors, locations: [0.0, 0.52, 1.0]) {
        ctx.drawLinearGradient(
            bgGrad,
            start: CGPoint(x: 160, y: 100),
            end: CGPoint(x: 860, y: 924),
            options: []
        )
    }

    // Subtle top-right luminous glow
    let glowColors = [
        CGColor(red: 0.54, green: 0.82, blue: 1.0, alpha: 0.42),
        CGColor(red: 0.54, green: 0.82, blue: 1.0, alpha: 0.0),
    ] as CFArray
    if let glow = CGGradient(colorsSpace: colorSpace, colors: glowColors, locations: [0.0, 1.0]) {
        ctx.drawRadialGradient(
            glow,
            startCenter: CGPoint(x: 720, y: 780),
            startRadius: 0,
            endCenter: CGPoint(x: 720, y: 780),
            endRadius: 420,
            options: [.drawsBeforeStartLocation]
        )
    }

    // Subtle lower violet accent glow
    let lowerGlowColors = [
        CGColor(red: 0.46, green: 0.32, blue: 0.92, alpha: 0.30),
        CGColor(red: 0.46, green: 0.32, blue: 0.92, alpha: 0.0),
    ] as CFArray
    if let lowerGlow = CGGradient(colorsSpace: colorSpace, colors: lowerGlowColors, locations: [0.0, 1.0]) {
        ctx.drawRadialGradient(
            lowerGlow,
            startCenter: CGPoint(x: 260, y: 240),
            startRadius: 0,
            endCenter: CGPoint(x: 260, y: 240),
            endRadius: 380,
            options: [.drawsBeforeStartLocation]
        )
    }

    // Open research book emblem (lower/center)
    ctx.saveGState()
    ctx.setShadow(
        offset: CGSize(width: 0, height: -12),
        blur: 24,
        color: CGColor(red: 0.03, green: 0.07, blue: 0.22, alpha: 0.32)
    )

    // Left page
    let leftPage = NSBezierPath()
    leftPage.move(to: CGPoint(x: 500, y: 276))
    leftPage.curve(
        to: CGPoint(x: 242, y: 312),
        controlPoint1: CGPoint(x: 420, y: 318),
        controlPoint2: CGPoint(x: 315, y: 326)
    )
    leftPage.curve(
        to: CGPoint(x: 222, y: 334),
        controlPoint1: CGPoint(x: 229, y: 314),
        controlPoint2: CGPoint(x: 222, y: 322)
    )
    leftPage.line(to: CGPoint(x: 222, y: 586))
    leftPage.curve(
        to: CGPoint(x: 246, y: 608),
        controlPoint1: CGPoint(x: 222, y: 599),
        controlPoint2: CGPoint(x: 232, y: 608)
    )
    leftPage.curve(
        to: CGPoint(x: 500, y: 548),
        controlPoint1: CGPoint(x: 326, y: 608),
        controlPoint2: CGPoint(x: 432, y: 590)
    )
    leftPage.close()

    NSColor(calibratedWhite: 0.98, alpha: 0.96).setFill()
    leftPage.fill()

    // Right page
    let rightPage = NSBezierPath()
    rightPage.move(to: CGPoint(x: 524, y: 276))
    rightPage.curve(
        to: CGPoint(x: 782, y: 312),
        controlPoint1: CGPoint(x: 604, y: 318),
        controlPoint2: CGPoint(x: 709, y: 326)
    )
    rightPage.curve(
        to: CGPoint(x: 802, y: 334),
        controlPoint1: CGPoint(x: 795, y: 314),
        controlPoint2: CGPoint(x: 802, y: 322)
    )
    rightPage.line(to: CGPoint(x: 802, y: 586))
    rightPage.curve(
        to: CGPoint(x: 778, y: 608),
        controlPoint1: CGPoint(x: 802, y: 599),
        controlPoint2: CGPoint(x: 792, y: 608)
    )
    rightPage.curve(
        to: CGPoint(x: 524, y: 548),
        controlPoint1: CGPoint(x: 698, y: 608),
        controlPoint2: CGPoint(x: 592, y: 590)
    )
    rightPage.close()

    NSColor(calibratedRed: 0.90, green: 0.95, blue: 1.0, alpha: 0.95).setFill()
    rightPage.fill()

    // Subtle book base shadow bar
    let spineBase = NSBezierPath(roundedRect: CGRect(x: 492, y: 258, width: 40, height: 22), xRadius: 11, yRadius: 11)
    NSColor(calibratedRed: 0.78, green: 0.88, blue: 1.0, alpha: 0.82).setFill()
    spineBase.fill()
    ctx.restoreGState()

    // Clean stylized text lines on pages
    let lineColor = NSColor(calibratedRed: 0.25, green: 0.44, blue: 0.78, alpha: 0.34)
    lineColor.setStroke()
    for i in 0..<4 {
        let dy = CGFloat(i) * 50.0
        let lp = NSBezierPath()
        lp.lineWidth = 14
        lp.lineCapStyle = .round
        lp.move(to: CGPoint(x: 282, y: 528 - dy))
        lp.curve(
            to: CGPoint(x: 446, y: 496 - dy),
            controlPoint1: CGPoint(x: 344, y: 526 - dy),
            controlPoint2: CGPoint(x: 400, y: 514 - dy)
        )
        lp.stroke()

        let rp = NSBezierPath()
        rp.lineWidth = 14
        rp.lineCapStyle = .round
        rp.move(to: CGPoint(x: 578, y: 496 - dy))
        rp.curve(
            to: CGPoint(x: 742, y: 528 - dy),
            controlPoint1: CGPoint(x: 624, y: 514 - dy),
            controlPoint2: CGPoint(x: 680, y: 526 - dy)
        )
        rp.stroke()
    }

    // 4-point AI spark star floating above open book
    func drawSpark(center: CGPoint, outer: CGFloat, inner: CGFloat, color: NSColor) {
        let path = NSBezierPath()
        let pts: [CGPoint] = [
            CGPoint(x: center.x, y: center.y + outer),
            CGPoint(x: center.x + inner, y: center.y + inner),
            CGPoint(x: center.x + outer, y: center.y),
            CGPoint(x: center.x + inner, y: center.y - inner),
            CGPoint(x: center.x, y: center.y - outer),
            CGPoint(x: center.x - inner, y: center.y - inner),
            CGPoint(x: center.x - outer, y: center.y),
            CGPoint(x: center.x - inner, y: center.y + inner),
        ]
        path.move(to: pts[0])
        for i in 0..<4 {
            let p1 = pts[i * 2 + 1]
            let p2 = pts[(i * 2 + 2) % 8]
            path.curve(to: p2, controlPoint1: p1, controlPoint2: p1)
        }
        path.close()
        ctx.saveGState()
        ctx.setShadow(
            offset: .zero,
            blur: outer * 0.35,
            color: CGColor(red: 1.0, green: 0.94, blue: 0.65, alpha: 0.72)
        )
        color.setFill()
        path.fill()
        ctx.restoreGState()
    }

    drawSpark(
        center: CGPoint(x: 512, y: 734),
        outer: 112,
        inner: 24,
        color: NSColor(calibratedRed: 1.0, green: 0.96, blue: 0.76, alpha: 1.0)
    )
    drawSpark(
        center: CGPoint(x: 650, y: 794),
        outer: 40,
        inner: 10,
        color: NSColor(calibratedWhite: 1.0, alpha: 0.92)
    )
    drawSpark(
        center: CGPoint(x: 382, y: 774),
        outer: 28,
        inner: 7,
        color: NSColor(calibratedRed: 0.75, green: 0.92, blue: 1.0, alpha: 0.88)
    )

    // Inner specular border
    let rimPath = NSBezierPath(roundedRect: tileRect.insetBy(dx: 4, dy: 4), xRadius: 182, yRadius: 182)
    rimPath.lineWidth = 8
    NSColor(calibratedWhite: 1.0, alpha: 0.22).setStroke()
    rimPath.stroke()

    ctx.restoreGState()
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])
}

let specs: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

for (name, px) in specs {
    guard let data = renderIcon(pixelSize: px) else {
        fputs("Failed to render \(name)\n", stderr)
        exit(1)
    }
    try data.write(to: iconsetURL.appendingPathComponent(name))
}
