import CoreGraphics
import Foundation

/// Source location where a Codex-compatible pet package was discovered.
public enum PetSourceKind: String, Codable, Equatable, Sendable {
    case bundled
    case userLibrary
    case codex
}

/// Atlas sheet target for rendering a sprite cell.
public enum PetAtlasSlot: String, Codable, Equatable, Sendable {
    case base
    case extra
}

/// Screen edge docking state when the user tucks the pet aside to free desktop space.
public enum PetDockedEdge: String, Codable, Equatable, Sendable {
    case none
    case left
    case right

    public static func parse(_ raw: String) -> PetDockedEdge {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "left": return .left
        case "right": return .right
        default: return .none
        }
    }
}

/// Custom extra action row declared in `pet.json` (rendered from `extraSpritesheetPath`).
public struct PetExtraAction: Codable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let statusText: String
    public let row: Int
    public let frameDurations: [TimeInterval]
    public let defaultCycles: Int
    public let dockEdge: PetDockedEdge
    public let hideShadow: Bool
    public let idleEligible: Bool

    public init(
        id: String,
        label: String,
        statusText: String = "",
        row: Int,
        frameDurations: [TimeInterval],
        defaultCycles: Int = 4,
        dockEdge: PetDockedEdge = .none,
        hideShadow: Bool? = nil,
        idleEligible: Bool? = nil
    ) {
        self.id = id
        self.label = label
        self.statusText = statusText
        self.row = max(0, row)
        let validDurations = frameDurations.prefix(PetSpriteGrid.columns).map { max(0.04, $0) }
        self.frameDurations = validDurations.isEmpty ? [0.22] : Array(validDurations)
        self.defaultCycles = max(1, defaultCycles)
        self.dockEdge = dockEdge
        self.hideShadow = hideShadow ?? (dockEdge != .none)
        self.idleEligible = idleEligible ?? (dockEdge == .none)
    }

    private enum CodingKeys: String, CodingKey {
        case id, label, statusText, row, frameDurations, defaultCycles, dockEdge, hideShadow, idleEligible
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawId = try c.decode(String.self, forKey: .id).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawId.isEmpty else {
            throw DecodingError.dataCorruptedError(forKey: .id, in: c, debugDescription: "PetExtraAction id cannot be empty")
        }
        let rawLabel = (try c.decodeIfPresent(String.self, forKey: .label) ?? rawId)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let rawStatus = (try c.decodeIfPresent(String.self, forKey: .statusText) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let rawRow = try c.decode(Int.self, forKey: .row)
        let rawDurations = try c.decodeIfPresent([TimeInterval].self, forKey: .frameDurations) ?? [0.22]
        let rawCycles = try c.decodeIfPresent(Int.self, forKey: .defaultCycles) ?? 4
        let rawEdge = try c.decodeIfPresent(String.self, forKey: .dockEdge) ?? "none"
        let parsedEdge = PetDockedEdge.parse(rawEdge)
        let rawHideShadow = try c.decodeIfPresent(Bool.self, forKey: .hideShadow)
        let rawIdleEligible = try c.decodeIfPresent(Bool.self, forKey: .idleEligible)

        self.init(
            id: rawId,
            label: rawLabel.isEmpty ? rawId : rawLabel,
            statusText: rawStatus,
            row: rawRow,
            frameDurations: rawDurations,
            defaultCycles: rawCycles,
            dockEdge: parsedEdge,
            hideShadow: rawHideShadow,
            idleEligible: rawIdleEligible
        )
    }

    public var frameCount: Int { frameDurations.count }

    public var totalCycleDuration: TimeInterval {
        frameDurations.reduce(0, +)
    }

    public func toSummaryDict() -> [String: Any] {
        [
            "id": id,
            "label": label,
            "statusText": statusText,
            "row": row,
            "frameCount": frameCount,
            "defaultCycles": defaultCycles,
            "dockEdge": dockEdge.rawValue,
            "hideShadow": hideShadow,
            "idleEligible": idleEligible,
        ]
    }
}

/// Codex V1/V2 `pet.json` manifest contract (with optional Siling extra-actions extension).
public struct PetManifest: Codable, Equatable, Sendable {
    public let id: String
    public let displayName: String
    public let description: String
    public let spriteVersionNumber: Int
    public let spritesheetPath: String
    public let extraSpritesheetPath: String?
    public let extraActions: [PetExtraAction]

    public init(
        id: String,
        displayName: String,
        description: String = "",
        spriteVersionNumber: Int = 2,
        spritesheetPath: String = "spritesheet.webp",
        extraSpritesheetPath: String? = nil,
        extraActions: [PetExtraAction] = []
    ) {
        self.id = id
        self.displayName = displayName
        self.description = description
        self.spriteVersionNumber = spriteVersionNumber
        self.spritesheetPath = spritesheetPath
        self.extraSpritesheetPath = extraSpritesheetPath
        self.extraActions = extraActions
    }

    private enum CodingKeys: String, CodingKey {
        case id, displayName, description, spriteVersionNumber, spritesheetPath, extraSpritesheetPath, extraActions
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawId = try c.decode(String.self, forKey: .id).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawId.isEmpty else {
            throw DecodingError.dataCorruptedError(forKey: .id, in: c, debugDescription: "Pet manifest id cannot be empty")
        }
        self.id = rawId
        let rawName = (try c.decodeIfPresent(String.self, forKey: .displayName) ?? rawId)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        self.displayName = rawName.isEmpty ? rawId : rawName
        self.description = (try c.decodeIfPresent(String.self, forKey: .description) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        // Per Codex V2 contract, omitting spriteVersionNumber defaults to v1 (8x9).
        self.spriteVersionNumber = max(1, try c.decodeIfPresent(Int.self, forKey: .spriteVersionNumber) ?? 1)
        let rawSheet = (try c.decodeIfPresent(String.self, forKey: .spritesheetPath) ?? "spritesheet.webp")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        self.spritesheetPath = rawSheet.isEmpty ? "spritesheet.webp" : rawSheet
        let rawExtraSheet = (try c.decodeIfPresent(String.self, forKey: .extraSpritesheetPath) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        self.extraSpritesheetPath = rawExtraSheet.isEmpty ? nil : rawExtraSheet
        self.extraActions = (try c.decodeIfPresent([PetExtraAction].self, forKey: .extraActions)) ?? []
    }
}

/// Discovered pet package on disk (either bundled or custom user/Codex pet).
public struct PetPackage: Equatable, Sendable {
    public let manifest: PetManifest
    public let directoryURL: URL
    public let spritesheetURL: URL
    public let extraSpritesheetURL: URL?
    public let source: PetSourceKind

    public init(
        manifest: PetManifest,
        directoryURL: URL,
        spritesheetURL: URL,
        extraSpritesheetURL: URL? = nil,
        source: PetSourceKind
    ) {
        self.manifest = manifest
        self.directoryURL = directoryURL
        self.spritesheetURL = spritesheetURL
        self.extraSpritesheetURL = extraSpritesheetURL
        self.source = source
    }

    public var id: String { manifest.id }
    public var displayName: String { manifest.displayName }
    public var description: String { manifest.description }
    public var spriteVersionNumber: Int { manifest.spriteVersionNumber }
    public var supportsLookDirections: Bool { manifest.spriteVersionNumber >= 2 }
    public var extraActions: [PetExtraAction] {
        extraSpritesheetURL == nil ? [] : manifest.extraActions
    }
    public var interactiveExtraActions: [PetExtraAction] {
        extraActions.filter { $0.dockEdge == .none }
    }
    public var idleEligibleExtraActions: [PetExtraAction] {
        extraActions.filter { $0.idleEligible && $0.dockEdge == .none }
    }
    public var supportsEdgeDock: Bool {
        dockAction(for: .left) != nil || dockAction(for: .right) != nil
    }

    public func extraAction(id actionId: String) -> PetExtraAction? {
        let clean = actionId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return extraActions.first { $0.id.lowercased() == clean }
    }

    public func dockAction(for edge: PetDockedEdge) -> PetExtraAction? {
        guard edge != .none else { return nil }
        return extraActions.first { $0.dockEdge == edge }
    }

    public func toSummaryDict() -> [String: Any] {
        [
            "id": id,
            "displayName": displayName,
            "description": description,
            "spriteVersionNumber": spriteVersionNumber,
            "supportsLookDirections": supportsLookDirections,
            "supportsEdgeDock": supportsEdgeDock,
            "extraActions": extraActions.map { $0.toSummaryDict() },
            "source": source.rawValue,
        ]
    }
}

/// Discovers Codex-compatible pet packages (`pet.json` + transparent PNG/WebP spritesheet).
public enum PetCatalog {
    public static func defaultSearchRoots(
        bundleResourceURL: URL? = Bundle.main.resourceURL,
        workspaceCheckout: String? = nil,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> [(url: URL, source: PetSourceKind)] {
        var roots: [(URL, PetSourceKind)] = [
            (homeDirectory.appendingPathComponent(".siling-pets", isDirectory: true), .userLibrary),
            (homeDirectory.appendingPathComponent(".codex/pets", isDirectory: true), .codex),
        ]
        var hasBundledPetsDir = false
        if let resURL = bundleResourceURL {
            let bundledPets = resURL.appendingPathComponent("pets", isDirectory: true)
            roots.append((bundledPets, .bundled))
            hasBundledPetsDir = FileManager.default.fileExists(atPath: bundledPets.path)
        }
        // Only fall back to workspaceCheckout when running unbundled (avoids touching ~/Documents
        // from an installed ~/Applications/.app bundle, which can trigger a blocking macOS TCC prompt).
        if !hasBundledPetsDir, let checkout = workspaceCheckout, !checkout.isEmpty {
            let checkoutURL = URL(fileURLWithPath: checkout, isDirectory: true)
            roots.append((checkoutURL.appendingPathComponent("apps/desktop-macos/Resources/pets", isDirectory: true), .bundled))
            roots.append((checkoutURL.appendingPathComponent("code/mac-clipper/Resources/pets", isDirectory: true), .bundled))
        }
        return roots
    }

    public static func discoverPets(
        searchRoots: [(url: URL, source: PetSourceKind)]
    ) -> [PetPackage] {
        let fm = FileManager.default
        var seenIds = Set<String>()
        var result: [PetPackage] = []

        for (rootURL, source) in searchRoots {
            guard fm.fileExists(atPath: rootURL.path),
                  let children = try? fm.contentsOfDirectory(
                    at: rootURL,
                    includingPropertiesForKeys: [.isDirectoryKey],
                    options: [.skipsHiddenFiles]
                  ) else {
                continue
            }
            let sortedChildren = children.sorted { $0.lastPathComponent < $1.lastPathComponent }
            for dir in sortedChildren {
                guard let pkg = loadPackage(at: dir, source: source),
                      seenIds.insert(pkg.id).inserted else {
                    continue
                }
                result.append(pkg)
            }
        }
        return result
    }

    public static func loadPackage(at directoryURL: URL, source: PetSourceKind) -> PetPackage? {
        let fm = FileManager.default
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: directoryURL.path, isDirectory: &isDir), isDir.boolValue else {
            return nil
        }
        let manifestURL = directoryURL.appendingPathComponent("pet.json")
        guard let data = try? Data(contentsOf: manifestURL),
              let manifest = try? JSONDecoder().decode(PetManifest.self, from: data) else {
            return nil
        }
        let canonicalDir = directoryURL.standardizedFileURL
        let sheetURL = canonicalDir.appendingPathComponent(manifest.spritesheetPath).standardizedFileURL
        let dirPrefix = canonicalDir.path.hasSuffix("/") ? canonicalDir.path : canonicalDir.path + "/"
        guard sheetURL.path.hasPrefix(dirPrefix),
              fm.fileExists(atPath: sheetURL.path) else {
            return nil
        }

        var extraSheetURL: URL? = nil
        if let extraRel = manifest.extraSpritesheetPath {
            let candidate = canonicalDir.appendingPathComponent(extraRel).standardizedFileURL
            guard candidate.path.hasPrefix(dirPrefix) else {
                return nil
            }
            if fm.fileExists(atPath: candidate.path) {
                extraSheetURL = candidate
            }
        }

        return PetPackage(
            manifest: manifest,
            directoryURL: canonicalDir,
            spritesheetURL: sheetURL,
            extraSpritesheetURL: extraSheetURL,
            source: source
        )
    }

    public static func resolvePet(id preferredId: String, in catalog: [PetPackage]) -> PetPackage? {
        let clean = preferredId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !clean.isEmpty, let exact = catalog.first(where: { $0.id == clean }) {
            return exact
        }
        return catalog.first(where: { $0.id == "yuezheng-ling" }) ?? catalog.first
    }
}

/// Display scale presets preserving exact Codex `192:208` aspect ratio.
public enum PetSizePreset: String, CaseIterable, Codable, Equatable, Sendable {
    case small
    case medium
    case large

    public var label: String {
        switch self {
        case .small: return "小巧"
        case .medium: return "标准"
        case .large: return "较大"
        }
    }

    /// Logical point dimensions matching the 192×208 sprite cell aspect ratio.
    public var pointSize: CGSize {
        switch self {
        case .small: return CGSize(width: 72, height: 78)
        case .medium: return CGSize(width: 96, height: 104)
        case .large: return CGSize(width: 114, height: 124)
        }
    }

    public static func parse(_ raw: String) -> PetSizePreset {
        PetSizePreset(rawValue: raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) ?? .medium
    }
}

/// Standard Codex V1/V2 animation rows (`0...8`) with official per-frame durations.
public enum PetAnimationState: String, CaseIterable, Codable, Equatable, Sendable {
    case idle
    case runningRight = "running-right"
    case runningLeft = "running-left"
    case waving
    case jumping
    case failed
    case waiting
    case running
    case review

    public var rowIndex: Int {
        switch self {
        case .idle: return 0
        case .runningRight: return 1
        case .runningLeft: return 2
        case .waving: return 3
        case .jumping: return 4
        case .failed: return 5
        case .waiting: return 6
        case .running: return 7
        case .review: return 8
        }
    }

    /// Official Codex V2 frame durations (in seconds) from `animation-rows.md`.
    public var frameDurations: [TimeInterval] {
        switch self {
        case .idle:
            return [0.28, 0.11, 0.11, 0.14, 0.14, 0.32]
        case .runningRight, .runningLeft:
            return [0.12, 0.12, 0.12, 0.12, 0.12, 0.12, 0.12, 0.22]
        case .waving:
            return [0.14, 0.14, 0.14, 0.28]
        case .jumping:
            return [0.14, 0.14, 0.14, 0.14, 0.28]
        case .failed:
            return [0.14, 0.14, 0.14, 0.14, 0.14, 0.14, 0.14, 0.24]
        case .waiting:
            return [0.15, 0.15, 0.15, 0.15, 0.15, 0.26]
        case .running:
            return [0.12, 0.12, 0.12, 0.12, 0.12, 0.22]
        case .review:
            return [0.15, 0.15, 0.15, 0.15, 0.15, 0.28]
        }
    }

    public var frameCount: Int { frameDurations.count }

    public var loopsByDefault: Bool {
        switch self {
        case .waving, .jumping, .failed:
            return false
        default:
            return true
        }
    }

    public var totalCycleDuration: TimeInterval {
        frameDurations.reduce(0, +)
    }
}

/// Geometry helper for Codex V1 (`8×9`) and V2 (`8×11`) sprite atlases.
public enum PetSpriteGrid {
    public static let columns = 8
    public static let v1Rows = 9
    public static let v2Rows = 11
    public static let standardCellWidth = 192
    public static let standardCellHeight = 208

    public static func rowCount(for spriteVersionNumber: Int, imageHeight: Int, imageWidth: Int) -> Int {
        if spriteVersionNumber >= 2 {
            // Confirm image actually has room for 11 rows (e.g., 1536x2288)
            if imageWidth > 0 && imageHeight > 0 {
                let ratio = Double(imageHeight) / Double(imageWidth)
                if ratio > 1.35 {
                    return v2Rows
                }
            }
            return v1Rows
        }
        return v1Rows
    }

    /// Computes total rows in an optional extra-actions companion sheet (same `8`-column, `192×208` aspect cells).
    public static func extraRowCount(
        imageHeight: Int,
        imageWidth: Int,
        declaredActions: [PetExtraAction]
    ) -> Int {
        let minDeclared = (declaredActions.map(\.row).max() ?? 0) + 1
        guard imageWidth > 0 && imageHeight > 0 else {
            return max(1, minDeclared)
        }
        let cellAspect = Double(standardCellHeight) / Double(standardCellWidth) // 208 / 192
        let estimated = Int((Double(imageHeight) / (Double(imageWidth) / Double(columns) * cellAspect)).rounded())
        return max(minDeclared, max(1, estimated))
    }

    /// Returns the pixel crop rectangle in top-left origin coordinates (`CGImage.cropping(to:)`).
    public static func cropRect(
        row: Int,
        column: Int,
        imageWidth: Int,
        imageHeight: Int,
        totalRows: Int
    ) -> CGRect {
        let clampedCols = max(1, columns)
        let clampedRows = max(1, totalRows)
        let safeCol = max(0, min(clampedCols - 1, column))
        let safeRow = max(0, min(clampedRows - 1, row))
        let cellW = CGFloat(imageWidth) / CGFloat(clampedCols)
        let cellH = CGFloat(imageHeight) / CGFloat(clampedRows)
        return CGRect(
            x: (CGFloat(safeCol) * cellW).rounded(),
            y: (CGFloat(safeRow) * cellH).rounded(),
            width: cellW.rounded(),
            height: cellH.rounded()
        )
    }
}

/// Exact Codex V2 16-direction clockwise cursor look-direction calculator.
///
/// Row 9 (`0...7`): `000, 022.5, 045, 067.5, 090, 112.5, 135, 157.5` degrees.
/// Row 10 (`8...15`): `180, 202.5, 225, 247.5, 270, 292.5, 315, 337.5` degrees.
/// `000°` = screen-up (12 o'clock), `090°` = screen-right, `180°` = screen-down, `270°` = screen-left.
/// Inside `deadzoneRadius`, returns `nil` so the pet falls back to calm `idle`.
public enum PetLookCalculator {
    public static let sectorCount = 16
    public static let sectorDegrees: Double = 360.0 / Double(sectorCount) // 22.5°

    /// Computes clockwise sector index `0...15` from `headCenter` toward `cursor` in macOS
    /// bottom-up screen coordinates (`+x` right, `+y` up).
    public static func directionIndex(
        fromHeadCenter headCenter: CGPoint,
        toCursor cursor: CGPoint,
        deadzoneRadius: CGFloat = 34.0,
        maxRange: CGFloat = 1100.0,
        previousIndex: Int? = nil,
        hysteresisDegrees: Double = 4.5
    ) -> Int? {
        let dx = Double(cursor.x - headCenter.x)
        let dy = Double(cursor.y - headCenter.y)
        let dist = hypot(dx, dy)
        if dist < Double(deadzoneRadius) || dist > Double(maxRange) {
            return nil
        }

        // atan2(dx, dy): 0° at (0, +1) up, +90° at (+1, 0) right, 180° at (0, -1) down, 270° at (-1, 0) left.
        var degrees = atan2(dx, dy) * 180.0 / .pi
        if degrees < 0 {
            degrees += 360.0
        }

        if let prev = previousIndex, prev >= 0, prev < sectorCount {
            let prevCenter = Double(prev) * sectorDegrees
            var diff = abs(degrees - prevCenter)
            if diff > 180.0 {
                diff = 360.0 - diff
            }
            if diff <= (sectorDegrees * 0.5) + hysteresisDegrees {
                return prev
            }
        }

        let bucket = Int(((degrees + (sectorDegrees * 0.5)) / sectorDegrees).truncatingRemainder(dividingBy: Double(sectorCount)))
        return max(0, min(sectorCount - 1, bucket))
    }

    public static func atlasCell(forDirectionIndex index: Int) -> (row: Int, column: Int) {
        let clamped = ((index % sectorCount) + sectorCount) % sectorCount
        if clamped < 8 {
            return (row: 9, column: clamped)
        }
        return (row: 10, column: clamped - 8)
    }
}

/// Relative side where the character's dialogue bubble floats (or which bubble edge hosts the tail).
public enum PetBubblePlacement: String, Codable, Equatable, Sendable {
    case top
    case bottom
    case left
    case right

    /// Opposite edge on the bubble itself where the pointer tail attaches toward the pet.
    public var tailEdge: PetBubblePlacement {
        switch self {
        case .top: return .bottom
        case .bottom: return .top
        case .left: return .right
        case .right: return .left
        }
    }
}

/// Computed screen geometry for the decoupled character dialogue speech bubble.
public struct PetBubbleLayout: Equatable, Sendable {
    public let placement: PetBubblePlacement
    public let tailEdge: PetBubblePlacement
    /// Exact frame of the speech bubble (body + protruding tail) in macOS screen coordinates.
    public let frame: CGRect
    /// Distance along `tailEdge` from its leading edge (left for horizontal edges, bottom for vertical edges)
    /// to the center of the pointer tail pointing directly at the character.
    public let tailOffsetFromLeading: CGFloat

    public init(
        placement: PetBubblePlacement,
        tailEdge: PetBubblePlacement,
        frame: CGRect,
        tailOffsetFromLeading: CGFloat
    ) {
        self.placement = placement
        self.tailEdge = tailEdge
        self.frame = frame
        self.tailOffsetFromLeading = tailOffsetFromLeading
    }
}

/// Pure screen-space layout engine for the character dialogue bubble so it NEVER pushes the pet
/// away from screen edges and always picks the cleanest non-overlapping position with a pointing tail.
public enum PetBubbleLayoutCalculator {
    public static let defaultHoverLingerSeconds: TimeInterval = 2.0

    public static func computeLayout(
        petRect: CGRect,
        bubbleBodySize: CGSize,
        visibleFrame: CGRect,
        dockedEdge: PetDockedEdge,
        tailHeight: CGFloat = 8.0,
        tailWidth: CGFloat = 14.0,
        cornerRadius: CGFloat = 15.0,
        gap: CGFloat = 4.0,
        screenMargin: CGFloat = 8.0
    ) -> PetBubbleLayout {
        let bodyW = max(44.0, bubbleBodySize.width)
        let bodyH = max(28.0, bubbleBodySize.height)
        let vis = visibleFrame
        let minX = vis.minX + screenMargin
        let maxX = vis.maxX - screenMargin
        let minY = vis.minY + screenMargin
        let maxY = vis.maxY - screenMargin

        // When edge-docked, the peeking silhouette occupies the clinging half of the sprite cell.
        let anchorLeft: CGFloat = (dockedEdge == .right) ? (petRect.minX + petRect.width * 0.44) : petRect.minX
        let anchorRight: CGFloat = (dockedEdge == .left) ? (petRect.minX + petRect.width * 0.56) : petRect.maxX
        let anchorMidX: CGFloat = (anchorLeft + anchorRight) * 0.5
        let anchorHeadY: CGFloat = petRect.minY + petRect.height * 0.62

        let distLeft = max(0, anchorLeft - minX)
        let distRight = max(0, maxX - anchorRight)
        let distTop = max(0, maxY - petRect.maxY)
        let distBottom = max(0, petRect.minY - minY)

        // Choose natural dialogue preference order based on where the character sits on screen.
        let candidates: [PetBubblePlacement]
        if dockedEdge == .right || (dockedEdge == .none && distRight <= 26.0 && distLeft > distRight) {
            candidates = [.left, .top, .bottom, .right]
        } else if dockedEdge == .left || (dockedEdge == .none && distLeft <= 26.0 && distRight > distLeft) {
            candidates = [.right, .top, .bottom, .left]
        } else {
            candidates = [.top, .bottom, .left, .right]
        }

        func availableSpace(for p: PetBubblePlacement) -> CGFloat {
            switch p {
            case .top: return distTop - gap
            case .bottom: return distBottom - gap
            case .left: return distLeft - gap
            case .right: return distRight - gap
            }
        }

        func requiredSpace(for p: PetBubblePlacement) -> CGFloat {
            switch p {
            case .top, .bottom: return bodyH + tailHeight
            case .left, .right: return bodyW + tailHeight
            }
        }

        let chosen: PetBubblePlacement
        if let firstFit = candidates.first(where: { availableSpace(for: $0) >= requiredSpace(for: $0) }) {
            chosen = firstFit
        } else {
            // Tiny screen fallback: choose side with best clearance ratio
            chosen = candidates.max(by: {
                (availableSpace(for: $0) - requiredSpace(for: $0)) < (availableSpace(for: $1) - requiredSpace(for: $1))
            }) ?? .top
        }

        let tailEdge = chosen.tailEdge
        let minHorizTail = min(bodyW * 0.5, cornerRadius + tailWidth * 0.55)
        let minVertTail = min(bodyH * 0.5, cornerRadius + tailWidth * 0.55)

        let frame: CGRect
        let tailOffset: CGFloat

        switch chosen {
        case .top:
            let totalW = bodyW
            let totalH = bodyH + tailHeight
            let rawX = anchorMidX - totalW * 0.5
            let clampedX = min(max(minX, rawX), max(minX, maxX - totalW))
            let rawY = petRect.maxY + gap
            let clampedY = min(max(minY, rawY), max(minY, maxY - totalH))
            frame = CGRect(x: clampedX.rounded(), y: clampedY.rounded(), width: totalW, height: totalH)
            tailOffset = min(max(minHorizTail, anchorMidX - frame.minX), max(minHorizTail, totalW - minHorizTail))

        case .bottom:
            let totalW = bodyW
            let totalH = bodyH + tailHeight
            let rawX = anchorMidX - totalW * 0.5
            let clampedX = min(max(minX, rawX), max(minX, maxX - totalW))
            let rawY = petRect.minY - gap - totalH
            let clampedY = min(max(minY, rawY), max(minY, maxY - totalH))
            frame = CGRect(x: clampedX.rounded(), y: clampedY.rounded(), width: totalW, height: totalH)
            tailOffset = min(max(minHorizTail, anchorMidX - frame.minX), max(minHorizTail, totalW - minHorizTail))

        case .left:
            let totalW = bodyW + tailHeight
            let totalH = bodyH
            let rawX = anchorLeft - gap - totalW
            let clampedX = min(max(minX, rawX), max(minX, maxX - totalW))
            let rawY = anchorHeadY - totalH * 0.5
            let clampedY = min(max(minY, rawY), max(minY, maxY - totalH))
            frame = CGRect(x: clampedX.rounded(), y: clampedY.rounded(), width: totalW, height: totalH)
            tailOffset = min(max(minVertTail, anchorHeadY - frame.minY), max(minVertTail, totalH - minVertTail))

        case .right:
            let totalW = bodyW + tailHeight
            let totalH = bodyH
            let rawX = anchorRight + gap
            let clampedX = min(max(minX, rawX), max(minX, maxX - totalW))
            let rawY = anchorHeadY - totalH * 0.5
            let clampedY = min(max(minY, rawY), max(minY, maxY - totalH))
            frame = CGRect(x: clampedX.rounded(), y: clampedY.rounded(), width: totalW, height: totalH)
            tailOffset = min(max(minVertTail, anchorHeadY - frame.minY), max(minVertTail, totalH - minVertTail))
        }

        return PetBubbleLayout(
            placement: chosen,
            tailEdge: tailEdge,
            frame: frame,
            tailOffsetFromLeading: tailOffset
        )
    }
}

/// Pure geometry helper for magnetic desktop edge snapping & flush peeking layout.
public enum PetEdgeSnapCalculator {
    /// Checks whether another connected monitor borders `edge` of `screenFrame`, so dragging
    /// across adjacent displays never traps the pet on an interior monitor boundary.
    public static func hasAdjacentScreen(
        to edge: PetDockedEdge,
        of screenFrame: CGRect,
        allScreenFrames: [CGRect],
        tolerance: CGFloat = 12.0
    ) -> Bool {
        guard edge != .none else { return false }
        for other in allScreenFrames {
            if other == screenFrame { continue }
            let verticalOverlap = min(screenFrame.maxY, other.maxY) - max(screenFrame.minY, other.minY)
            guard verticalOverlap > 40 else { continue }
            switch edge {
            case .left:
                if abs(other.maxX - screenFrame.minX) <= tolerance { return true }
            case .right:
                if abs(other.minX - screenFrame.maxX) <= tolerance { return true }
            case .none:
                break
            }
        }
        return false
    }

    /// Detects whether the pet should snap onto, remain docked to, or unsnap from a vertical screen edge.
    ///
    /// Measures distance from the character's **visible silhouette** (not the transparent cell margins)
    /// so the pet only snaps when deliberately pushed right up against the screen edge, and unsnaps
    /// immediately with minimal drag distance.
    public static func detectEdgeSnap(
        petRect: CGRect,
        visibleFrame: CGRect,
        currentEdge: PetDockedEdge,
        snapThreshold: CGFloat = 10.0,
        unsnapThreshold: CGFloat = 14.0,
        allowLeft: Bool = true,
        allowRight: Bool = true
    ) -> PetDockedEdge {
        // Standing sprites sit centered inside the 192×208 cell with ~18% transparent padding on each side;
        // docked sprites hug the clinging edge directly (0% padding on the docked side).
        let standingInset = petRect.width * 0.18
        let leftSilhouetteX = (currentEdge == .left) ? petRect.minX : (petRect.minX + standingInset)
        let rightSilhouetteX = (currentEdge == .right) ? petRect.maxX : (petRect.maxX - standingInset)

        let distLeft = leftSilhouetteX - visibleFrame.minX
        let distRight = visibleFrame.maxX - rightSilhouetteX

        if currentEdge == .left {
            if allowLeft && distLeft <= unsnapThreshold {
                return .left
            }
            if allowRight && (visibleFrame.maxX - (petRect.maxX - standingInset)) <= snapThreshold {
                return .right
            }
            return .none
        }

        if currentEdge == .right {
            if allowRight && distRight <= unsnapThreshold {
                return .right
            }
            if allowLeft && ((petRect.minX + standingInset) - visibleFrame.minX) <= snapThreshold {
                return .left
            }
            return .none
        }

        let canSnapLeft = allowLeft && distLeft <= snapThreshold
        let canSnapRight = allowRight && distRight <= snapThreshold
        if canSnapLeft && canSnapRight {
            return distLeft <= distRight ? .left : .right
        }
        if canSnapLeft { return .left }
        if canSnapRight { return .right }
        return .none
    }

    /// Computes the target panel origin when docked to a vertical edge.
    ///
    /// Aligns the sprite cell flush against the physical screen edge so her clinging pose kisses
    /// the monitor bezel with zero gap. In Pet Mode, the dialogue bubble lives in an independent
    /// floating panel (`hasInteractiveOverlay == false`), so the pet is never pushed off the edge.
    public static func dockedPanelOrigin(
        panelFrame: CGRect,
        petRectInWindow: CGRect,
        visibleFrame: CGRect,
        edge: PetDockedEdge,
        hasInteractiveOverlay: Bool
    ) -> CGPoint {
        var origin = panelFrame.origin
        switch edge {
        case .right:
            if hasInteractiveOverlay {
                origin.x = visibleFrame.maxX - panelFrame.width - 4.0
            } else {
                origin.x = visibleFrame.maxX - petRectInWindow.maxX
            }
        case .left:
            if hasInteractiveOverlay {
                origin.x = visibleFrame.minX + 4.0
            } else {
                origin.x = visibleFrame.minX - petRectInWindow.minX
            }
        case .none:
            if origin.x + panelFrame.width > visibleFrame.maxX {
                origin.x = visibleFrame.maxX - panelFrame.width - 4.0
            }
            if origin.x < visibleFrame.minX {
                origin.x = visibleFrame.minX + 4.0
            }
        }

        if origin.y + panelFrame.height > visibleFrame.maxY {
            origin.y = visibleFrame.maxY - panelFrame.height - 4.0
        }
        if origin.y < visibleFrame.minY {
            origin.y = visibleFrame.minY + 4.0
        }
        return origin
    }
}

/// Live AgentHub activity summary bridged from DSH (`POST /agent/status` or `op: "pet.status"`).
public struct PetAgentActivity: Codable, Equatable, Sendable {
    public let state: String // "idle" | "running" | "waiting" | "review" | "failed"
    public let runningCount: Int
    public let waitingCount: Int
    public let sessionKey: String
    public let providerId: String
    public let label: String
    public let detail: String
    public let updatedAtMs: Int64

    public static let idle = PetAgentActivity(
        state: "idle",
        runningCount: 0,
        waitingCount: 0,
        sessionKey: "",
        providerId: "",
        label: "",
        detail: "",
        updatedAtMs: 0
    )

    public init(
        state: String = "idle",
        runningCount: Int = 0,
        waitingCount: Int = 0,
        sessionKey: String = "",
        providerId: String = "",
        label: String = "",
        detail: String = "",
        updatedAtMs: Int64 = 0
    ) {
        self.state = state
        self.runningCount = max(0, runningCount)
        self.waitingCount = max(0, waitingCount)
        self.sessionKey = sessionKey
        self.providerId = providerId
        self.label = label
        self.detail = detail
        self.updatedAtMs = updatedAtMs
    }

    public static func fromDictionary(_ dict: [String: Any]) -> PetAgentActivity {
        let rawState = (dict["state"] as? String ?? "idle").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let allowed = Set(["idle", "running", "waiting", "review", "failed"])
        let normalizedState = allowed.contains(rawState) ? rawState : "idle"
        return PetAgentActivity(
            state: normalizedState,
            runningCount: (dict["runningCount"] as? Int) ?? 0,
            waitingCount: (dict["waitingCount"] as? Int) ?? 0,
            sessionKey: (dict["sessionKey"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            providerId: (dict["providerId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            label: (dict["label"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            detail: (dict["detail"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            updatedAtMs: (dict["updatedAtMs"] as? Int64) ?? Int64((dict["updatedAtMs"] as? Int) ?? 0)
        )
    }

    public var isActive: Bool { state != "idle" }
}

public enum PetStatusTone: String, Equatable, Sendable {
    case neutral
    case running
    case waiting
    case review
    case failed
    case recording
}

public struct PetRenderFrame: Equatable, Sendable {
    public let atlasSlot: PetAtlasSlot
    public let row: Int
    public let column: Int
    public let state: PetAnimationState
    public let extraActionId: String?
    public let isLooking: Bool
    public let lookDirectionIndex: Int?
    public let statusText: String
    public let statusTone: PetStatusTone
    public let jumpLiftProgress: CGFloat // 0 = grounded, >0 = airborne (used to soften contact shadow)
    public let hideShadow: Bool
    public let dockedEdge: PetDockedEdge

    public init(
        atlasSlot: PetAtlasSlot = .base,
        row: Int,
        column: Int,
        state: PetAnimationState,
        extraActionId: String? = nil,
        isLooking: Bool = false,
        lookDirectionIndex: Int? = nil,
        statusText: String = "",
        statusTone: PetStatusTone = .neutral,
        jumpLiftProgress: CGFloat = 0,
        hideShadow: Bool = false,
        dockedEdge: PetDockedEdge = .none
    ) {
        self.atlasSlot = atlasSlot
        self.row = row
        self.column = column
        self.state = state
        self.extraActionId = extraActionId
        self.isLooking = isLooking
        self.lookDirectionIndex = lookDirectionIndex
        self.statusText = statusText
        self.statusTone = statusTone
        self.jumpLiftProgress = jumpLiftProgress
        self.hideShadow = hideShadow
        self.dockedEdge = dockedEdge
    }
}

/// Deterministic Codex-style pet animation & status state machine.
///
/// Priority order (highest -> lowest):
/// 1. Manual dragging (`running-left` / `running-right` on horizontal velocity)
/// 2. Drop-target hover (`waiting` expectant pose)
/// 3. Active one-shot reaction or custom performance (`waving`, `jumping`, `sing-dance`, `play-guitar`, `write-song`, `write-letter`, ...)
/// 4. Persistent live state (`waiting` approval > `failed` error > `running` agent/recording > `review` completed/mail/paused)
/// 5. Desktop edge-clinging pose (`edge-cling-left` / `edge-cling-right`) when docked to a screen edge
/// 6. Autonomous roam (`running-left` / `running-right`) when explicitly enabled
/// 7. V2 16-direction cursor gaze (`look` rows 9–10) when idle & mouse active outside deadzone
/// 8. Calm `idle` breathing/blinking loop
public struct PetStateController: Equatable, Sendable {
    private enum ClipKind: Equatable, Sendable {
        case standard(PetAnimationState)
        case extra(PetExtraAction)

        var atlasSlot: PetAtlasSlot {
            switch self {
            case .standard: return .base
            case .extra: return .extra
            }
        }

        var rowIndex: Int {
            switch self {
            case .standard(let s): return s.rowIndex
            case .extra(let a): return a.row
            }
        }

        var frameDurations: [TimeInterval] {
            switch self {
            case .standard(let s): return s.frameDurations
            case .extra(let a): return a.frameDurations
            }
        }

        var frameCount: Int { frameDurations.count }

        var totalCycleDuration: TimeInterval {
            frameDurations.reduce(0, +)
        }

        var loopsByDefault: Bool {
            switch self {
            case .standard(let s): return s.loopsByDefault
            case .extra: return true
            }
        }

        var baseState: PetAnimationState {
            switch self {
            case .standard(let s): return s
            case .extra: return .idle
            }
        }

        var extraActionId: String? {
            switch self {
            case .standard: return nil
            case .extra(let a): return a.id
            }
        }

        var hideShadow: Bool {
            switch self {
            case .standard: return false
            case .extra(let a): return a.hideShadow
            }
        }

        var dockedEdge: PetDockedEdge {
            switch self {
            case .standard: return .none
            case .extra(let a): return a.dockEdge
            }
        }
    }

    private struct OneShotOverlay: Equatable, Sendable {
        let clip: ClipKind
        let statusText: String
        let statusTone: PetStatusTone
        var remainingCycles: Int
        var holdUntil: TimeInterval?
    }

    public var isDragging: Bool = false
    public var dragHorizontalVelocity: CGFloat = 0
    public var isDropTargeted: Bool = false
    public var recordingState: RecordingState = .idle
    public var hasActiveMailAlert: Bool = false
    public var agentActivity: PetAgentActivity = .idle
    public var agentActivityExpiresAt: TimeInterval? = nil
    public var dockedEdge: PetDockedEdge = .none
    public var availableExtraActions: [PetExtraAction] = []
    public var roamDirection: Int = 0 // -1 left, 0 still, +1 right
    public var lookDirectionIndex: Int? = nil

    private var oneShot: OneShotOverlay? = nil
    private var activeClip: ClipKind = .standard(.idle)
    private var frameIndex: Int = 0
    private var frameElapsed: TimeInterval = 0

    public init() {}

    public var hasActiveOneShot: Bool { oneShot != nil }

    public var activeExtraActionId: String? {
        activeClip.extraActionId
    }

    public mutating func triggerReaction(
        _ state: PetAnimationState,
        cycles: Int = 1,
        holdSeconds: TimeInterval = 0,
        statusText: String = "",
        statusTone: PetStatusTone = .neutral,
        now: TimeInterval
    ) {
        let clip = ClipKind.standard(state)
        let holdUntil: TimeInterval? = holdSeconds > 0 ? (now + clip.totalCycleDuration * Double(max(1, cycles)) + holdSeconds) : nil
        oneShot = OneShotOverlay(
            clip: clip,
            statusText: statusText,
            statusTone: statusTone,
            remainingCycles: max(1, cycles),
            holdUntil: holdUntil
        )
        activeClip = clip
        frameIndex = 0
        frameElapsed = 0
    }

    public mutating func triggerExtraAction(
        _ action: PetExtraAction,
        cycles: Int? = nil,
        holdSeconds: TimeInterval = 0,
        statusText: String? = nil,
        statusTone: PetStatusTone = .neutral,
        now: TimeInterval
    ) {
        let clip = ClipKind.extra(action)
        let count = max(1, cycles ?? action.defaultCycles)
        let label = statusText ?? action.statusText
        let holdUntil: TimeInterval? = holdSeconds > 0 ? (now + clip.totalCycleDuration * Double(count) + holdSeconds) : nil
        oneShot = OneShotOverlay(
            clip: clip,
            statusText: label,
            statusTone: statusTone,
            remainingCycles: count,
            holdUntil: holdUntil
        )
        activeClip = clip
        frameIndex = 0
        frameElapsed = 0
    }

    public mutating func clearOneShot() {
        oneShot = nil
    }

    public mutating func updateAgentActivity(
        _ activity: PetAgentActivity,
        now: TimeInterval,
        reviewDuration: TimeInterval = 18.0,
        failedDuration: TimeInterval = 8.0
    ) {
        let previousState = agentActivity.state
        let previousUpdated = agentActivity.updatedAtMs
        agentActivity = activity

        switch activity.state {
        case "review":
            agentActivityExpiresAt = now + reviewDuration
            if dockedEdge == .none && (previousState != "review" || activity.updatedAtMs != previousUpdated) {
                // Brief celebratory jump before settling into review pose if just finished a turn
                if previousState == "running" {
                    triggerReaction(.jumping, cycles: 1, statusText: activity.label, statusTone: .review, now: now)
                }
            }
        case "failed":
            agentActivityExpiresAt = now + failedDuration
            if dockedEdge == .none && (previousState != "failed" || activity.updatedAtMs != previousUpdated) {
                triggerReaction(.failed, cycles: 1, holdSeconds: 2.0, statusText: activity.label, statusTone: .failed, now: now)
            }
        default:
            agentActivityExpiresAt = nil
        }
    }

    public mutating func clearTransientAgentStatus() {
        if agentActivity.state == "review" || agentActivity.state == "failed" {
            agentActivity = .idle
            agentActivityExpiresAt = nil
        }
    }

    private func resolvedClip(now: TimeInterval) -> (clip: ClipKind, statusText: String, statusTone: PetStatusTone) {
        if isDragging {
            if dragHorizontalVelocity < -22 {
                return (.standard(.runningLeft), "", .neutral)
            }
            if dragHorizontalVelocity > 22 {
                return (.standard(.runningRight), "", .neutral)
            }
            return (.standard(.idle), "", .neutral)
        }

        if isDropTargeted {
            return (.standard(.waiting), "松手剪藏", .waiting)
        }

        if let overlay = oneShot {
            return (overlay.clip, overlay.statusText, overlay.statusTone)
        }

        // Check if timed agent review/failed state has expired
        let effectiveAgent: PetAgentActivity
        if let exp = agentActivityExpiresAt, now >= exp {
            effectiveAgent = .idle
        } else {
            effectiveAgent = agentActivity
        }

        // Resolve live status text & tone (used both in normal mode and as dialogue bubble while edge-docked)
        let liveStatus: (state: PetAnimationState, text: String, tone: PetStatusTone)?
        if effectiveAgent.state == "waiting" {
            let label = effectiveAgent.label.isEmpty ? "等待确认" : effectiveAgent.label
            liveStatus = (.waiting, label, .waiting)
        } else if effectiveAgent.state == "failed" {
            let label = effectiveAgent.label.isEmpty ? "任务出错" : effectiveAgent.label
            liveStatus = (.failed, label, .failed)
        } else if recordingState == .recording {
            liveStatus = (.running, "", .recording)
        } else if effectiveAgent.state == "running" {
            let label = effectiveAgent.label.isEmpty ? "Agent 工作中…" : effectiveAgent.label
            liveStatus = (.running, label, .running)
        } else if effectiveAgent.state == "review" {
            let label = effectiveAgent.label.isEmpty ? "已完成 · 待查看" : effectiveAgent.label
            liveStatus = (.review, label, .review)
        } else if recordingState == .paused {
            liveStatus = (.waiting, "录音已暂停", .waiting)
        } else if hasActiveMailAlert {
            liveStatus = (.review, "", .review)
        } else {
            liveStatus = nil
        }

        // Edge docking always preserves her clinging pose (even while agents/recording/mail are active)
        // while keeping the live status bubble visible beside her.
        if dockedEdge != .none,
           let dockAct = availableExtraActions.first(where: { $0.dockEdge == dockedEdge }) {
            return (.extra(dockAct), liveStatus?.text ?? "", liveStatus?.tone ?? .neutral)
        }

        if let live = liveStatus {
            return (.standard(live.state), live.text, live.tone)
        }
        if roamDirection < 0 {
            return (.standard(.runningLeft), "", .neutral)
        }
        if roamDirection > 0 {
            return (.standard(.runningRight), "", .neutral)
        }
        return (.standard(.idle), "", .neutral)
    }

    /// Resolves the desired animation state and optional status pill without advancing frame timers.
    public func resolvedState(now: TimeInterval) -> (state: PetAnimationState, statusText: String, statusTone: PetStatusTone) {
        let r = resolvedClip(now: now)
        return (r.clip.baseState, r.statusText, r.statusTone)
    }

    /// Advances animation timing by `dt` seconds and returns the current render frame.
    @discardableResult
    public mutating func step(
        dt: TimeInterval,
        now: TimeInterval,
        supportsLookDirections: Bool
    ) -> PetRenderFrame {
        if let exp = agentActivityExpiresAt, now >= exp {
            agentActivity = .idle
            agentActivityExpiresAt = nil
        }

        let resolved = resolvedClip(now: now)
        if resolved.clip != activeClip {
            activeClip = resolved.clip
            frameIndex = 0
            frameElapsed = 0
        }

        let durations = activeClip.frameDurations
        if !durations.isEmpty && dt > 0 {
            frameElapsed += dt
            while true {
                let safeIdx = min(frameIndex, durations.count - 1)
                let frameDur = durations[safeIdx]
                if frameElapsed < frameDur {
                    break
                }
                frameElapsed -= frameDur
                if frameIndex + 1 < durations.count {
                    frameIndex += 1
                } else if var overlay = oneShot, overlay.clip == activeClip {
                    if overlay.remainingCycles > 1 {
                        overlay.remainingCycles -= 1
                        oneShot = overlay
                        frameIndex = 0
                    } else if let holdUntil = overlay.holdUntil, now < holdUntil {
                        // Hold on final expressive frame until hold duration finishes
                        frameIndex = durations.count - 1
                        frameElapsed = 0
                        break
                    } else {
                        oneShot = nil
                        let nextResolved = resolvedClip(now: now)
                        activeClip = nextResolved.clip
                        frameIndex = 0
                        frameElapsed = 0
                        break
                    }
                } else if activeClip.loopsByDefault {
                    frameIndex = 0
                } else {
                    // Non-looping persistent state (e.g. failed): settle on last frame
                    frameIndex = durations.count - 1
                    frameElapsed = 0
                    break
                }
            }
        }

        return renderFrame(now: now, supportsLookDirections: supportsLookDirections)
    }

    public func renderFrame(now: TimeInterval, supportsLookDirections: Bool) -> PetRenderFrame {
        let resolved = resolvedClip(now: now)
        let clip = resolved.clip

        if case .standard(.idle) = clip,
           dockedEdge == .none,
           supportsLookDirections,
           let dirIdx = lookDirectionIndex {
            let cell = PetLookCalculator.atlasCell(forDirectionIndex: dirIdx)
            return PetRenderFrame(
                atlasSlot: .base,
                row: cell.row,
                column: cell.column,
                state: .idle,
                extraActionId: nil,
                isLooking: true,
                lookDirectionIndex: dirIdx,
                statusText: resolved.statusText,
                statusTone: resolved.statusTone,
                jumpLiftProgress: 0,
                hideShadow: false,
                dockedEdge: .none
            )
        }

        let clampedCol = max(0, min(clip.frameCount - 1, frameIndex))
        let lift: CGFloat
        if case .standard(.jumping) = clip {
            // Frames 1, 2, 3 are airborne (frame 2 is peak)
            switch clampedCol {
            case 1, 3: lift = 0.55
            case 2: lift = 1.0
            default: lift = 0.0
            }
        } else {
            lift = 0.0
        }

        return PetRenderFrame(
            atlasSlot: clip.atlasSlot,
            row: clip.rowIndex,
            column: clampedCol,
            state: clip.baseState,
            extraActionId: clip.extraActionId,
            isLooking: false,
            lookDirectionIndex: nil,
            statusText: resolved.statusText,
            statusTone: resolved.statusTone,
            jumpLiftProgress: lift,
            hideShadow: clip.hideShadow,
            dockedEdge: clip.dockedEdge
        )
    }
}
