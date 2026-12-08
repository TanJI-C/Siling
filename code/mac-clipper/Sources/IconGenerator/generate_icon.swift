import AppKit
import CoreGraphics
import Foundation

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: generate_icon <output.iconset>\n", stderr)
    exit(2)
}

let iconsetURL = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: iconsetURL, withIntermediateDirectories: true)

/// Authentic Apple macOS Big Sur–Sequoia continuous-curvature squircle (superellipse |x|^5 + |y|^5 = 1).
func makeSquirclePath(rect: CGRect, power: CGFloat = 5.0, steps: Int = 256) -> CGPath {
    let path = CGMutablePath()
    let cx = rect.midX
    let cy = rect.midY
    let rx = rect.width / 2.0
    let ry = rect.height / 2.0
    let invP = 2.0 / power

    for i in 0...steps {
        let theta = (CGFloat(i) / CGFloat(steps)) * 2.0 * .pi
        let ct = cos(theta)
        let st = sin(theta)
        let x = cx + rx * (ct >= 0 ? 1.0 : -1.0) * pow(abs(ct), invP)
        let y = cy + ry * (st >= 0 ? 1.0 : -1.0) * pow(abs(st), invP)
        if i == 0 {
            path.move(to: CGPoint(x: x, y: y))
        } else {
            path.addLine(to: CGPoint(x: x, y: y))
        }
    }
    path.closeSubpath()
    return path
}

func makeRedDiamondPath() -> CGPath {
    let p = CGMutablePath()
    p.move(to: CGPoint(x: 384, y: 472))
    p.addLine(to: CGPoint(x: 582, y: 274))
    p.addQuadCurve(to: CGPoint(x: 638, y: 274), control: CGPoint(x: 610, y: 246))
    p.addLine(to: CGPoint(x: 848, y: 484))
    p.addQuadCurve(to: CGPoint(x: 848, y: 540), control: CGPoint(x: 876, y: 512))
    p.addLine(to: CGPoint(x: 638, y: 750))
    p.addQuadCurve(to: CGPoint(x: 582, y: 750), control: CGPoint(x: 610, y: 778))
    p.addLine(to: CGPoint(x: 548, y: 716))
    return p
}

func makeWhiteDiamondSPath() -> CGPath {
    let p = CGMutablePath()
    p.move(to: CGPoint(x: 522, y: 342))
    p.addLine(to: CGPoint(x: 442, y: 262))
    p.addQuadCurve(to: CGPoint(x: 386, y: 262), control: CGPoint(x: 414, y: 234))
    p.addLine(to: CGPoint(x: 268, y: 380))
    p.addQuadCurve(to: CGPoint(x: 268, y: 436), control: CGPoint(x: 240, y: 408))
    p.addLine(to: CGPoint(x: 492, y: 660))
    p.addQuadCurve(to: CGPoint(x: 492, y: 716), control: CGPoint(x: 520, y: 688))
    p.addLine(to: CGPoint(x: 442, y: 766))
    p.addQuadCurve(to: CGPoint(x: 386, y: 766), control: CGPoint(x: 414, y: 794))
    p.addLine(to: CGPoint(x: 206, y: 586))
    return p
}

func makePolygon(_ pts: [(CGFloat, CGFloat)]) -> CGPath {
    let p = CGMutablePath()
    for (idx, pt) in pts.enumerated() {
        let cg = CGPoint(x: pt.0, y: pt.1)
        if idx == 0 { p.move(to: cg) } else { p.addLine(to: cg) }
    }
    p.closeSubpath()
    return p
}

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

    // Canonical 1024x1024 AppKit coordinate space (origin bottom-left, Y-up)
    let scale = size / 1024.0
    ctx.scaleBy(x: scale, y: scale)

    let obsidianInk = CGColor(red: 20.0 / 255.0, green: 20.0 / 255.0, blue: 23.0 / 255.0, alpha: 1.0)     // #141417
    let lingCrimson = CGColor(red: 224.0 / 255.0, green: 36.0 / 255.0, blue: 36.0 / 255.0, alpha: 1.0)    // #E02424
    let porcelainWhite = CGColor(red: 248.0 / 255.0, green: 247.0 / 255.0, blue: 244.0 / 255.0, alpha: 1.0) // #F8F7F4

    // Official macOS Big Sur+ squircle container (824x824 centered inside 1024x1024)
    let tileRect = CGRect(x: 100, y: 100, width: 824, height: 824)
    let squircle = makeSquirclePath(rect: tileRect)

    // Subtle authentic macOS outer drop shadow
    ctx.saveGState()
    ctx.setShadow(
        offset: CGSize(width: 0, height: -14),
        blur: 28,
        color: CGColor(red: 0.0, green: 0.0, blue: 0.0, alpha: 0.36)
    )
    ctx.setFillColor(obsidianInk)
    ctx.addPath(squircle)
    ctx.fillPath()
    ctx.restoreGState()

    // Clip inside squircle and render exact 1:1 Siling S1 Dark Framed vector mark
    ctx.saveGState()
    ctx.addPath(squircle)
    ctx.clip()

    ctx.setFillColor(obsidianInk)
    ctx.fill(tileRect)

    // Map SVG 1024x1024 (Y-down) cleanly onto tileRect (824x824)
    ctx.saveGState()
    let tileScale = tileRect.width / 1024.0
    ctx.translateBy(x: tileRect.minX, y: tileRect.maxY)
    ctx.scaleBy(x: tileScale, y: -tileScale)

    let redPath = makeRedDiamondPath()
    let sPath = makeWhiteDiamondSPath()

    // 1. Right Crimson Diamond (open along shared 45° Gestalt spine y - x = 168)
    ctx.setStrokeColor(lingCrimson)
    ctx.setLineWidth(52)
    ctx.setLineCap(.butt)
    ctx.setLineJoin(.round)
    ctx.addPath(redPath)
    ctx.strokePath()

    // 2. Knockout gap under Left White Diamond-S top crossing
    ctx.setStrokeColor(obsidianInk)
    ctx.setLineWidth(92)
    ctx.setLineCap(.round)
    ctx.setLineJoin(.round)
    ctx.addPath(sPath)
    ctx.strokePath()

    // 3. Left Porcelain-White 45° Diamond-Ring "S"
    ctx.setStrokeColor(porcelainWhite)
    ctx.setLineWidth(52)
    ctx.setLineCap(.round)
    ctx.setLineJoin(.round)
    ctx.addPath(sPath)
    ctx.strokePath()

    // 4. Centered Porcelain-White "i" rounded pill stem
    let iPill = CGPath(roundedRect: CGRect(x: 536, y: 510, width: 46, height: 106), cornerWidth: 23, cornerHeight: 23, transform: nil)
    ctx.setFillColor(porcelainWhite)
    ctx.addPath(iPill)
    ctx.fillPath()

    // 5. Yuezheng Ling White-Framed Crimson Diamond Dot (outer white -> inner crimson -> upper-left white specular facet)
    ctx.setFillColor(porcelainWhite)
    ctx.addPath(makePolygon([(559, 398), (609, 448), (559, 498), (509, 448)]))
    ctx.fillPath()

    ctx.setFillColor(lingCrimson)
    ctx.addPath(makePolygon([(559, 414), (593, 448), (559, 482), (525, 448)]))
    ctx.fillPath()

    ctx.setFillColor(porcelainWhite)
    ctx.addPath(makePolygon([(559, 423), (559, 448), (534, 448)]))
    ctx.fillPath()

    ctx.restoreGState()

    // Subtle crisp inner hairline rim so dark flat icon separates cleanly on dark macOS Docks
    let rimPath = makeSquirclePath(rect: tileRect.insetBy(dx: 3, dy: 3))
    ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.14))
    ctx.setLineWidth(6)
    ctx.addPath(rimPath)
    ctx.strokePath()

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
