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
    case rest
    case restTsundere

    public var isRestReminder: Bool {
        self == .rest || self == .restTsundere
    }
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

    private struct CenterStageOverride: Equatable, Sendable {
        let clip: ClipKind
        let statusText: String
        let statusTone: PetStatusTone
        let liftProgress: CGFloat?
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

    private var centerStageOverride: CenterStageOverride? = nil
    private var oneShot: OneShotOverlay? = nil
    private var activeClip: ClipKind = .standard(.idle)
    private var frameIndex: Int = 0
    private var frameElapsed: TimeInterval = 0

    public init() {}

    public var hasActiveOneShot: Bool { oneShot != nil }

    public var isCenterStageActive: Bool { centerStageOverride != nil }

    public var activeExtraActionId: String? {
        activeClip.extraActionId
    }

    public mutating func setCenterStageStandard(
        _ state: PetAnimationState,
        statusText: String = "",
        statusTone: PetStatusTone = .neutral,
        liftProgress: CGFloat? = nil
    ) {
        let clip = ClipKind.standard(state)
        let clipChanged = (activeClip != clip)
        centerStageOverride = CenterStageOverride(
            clip: clip,
            statusText: statusText,
            statusTone: statusTone,
            liftProgress: liftProgress
        )
        if clipChanged {
            activeClip = clip
            frameIndex = 0
            frameElapsed = 0
        }
    }

    public mutating func setCenterStageExtra(
        _ action: PetExtraAction,
        statusText: String = "",
        statusTone: PetStatusTone = .neutral,
        liftProgress: CGFloat? = nil
    ) {
        let clip = ClipKind.extra(action)
        let clipChanged = (activeClip != clip)
        centerStageOverride = CenterStageOverride(
            clip: clip,
            statusText: statusText,
            statusTone: statusTone,
            liftProgress: liftProgress
        )
        if clipChanged {
            activeClip = clip
            frameIndex = 0
            frameElapsed = 0
        }
    }

    public mutating func clearCenterStage() {
        centerStageOverride = nil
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

        if let stage = centerStageOverride {
            return (stage.clip, stage.statusText, stage.statusTone)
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
                } else if centerStageOverride != nil {
                    // Center-stage transitions and active break performances always loop continuously.
                    frameIndex = 0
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
           centerStageOverride == nil,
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
        if let explicitLift = centerStageOverride?.liftProgress {
            lift = max(0, min(1, explicitLift))
        } else if case .standard(.jumping) = clip {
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

/// Animation personality style for periodic rest reminders.
public enum PetRestReminderStyle: String, CaseIterable, Codable, Equatable, Sendable {
    case gentle
    case tsundere
    case random

    public var label: String {
        switch self {
        case .gentle: return "温柔端茶"
        case .tsundere: return "傲娇督促"
        case .random: return "随机轮换"
        }
    }

    public var shortLabel: String {
        switch self {
        case .gentle: return "温柔"
        case .tsundere: return "傲娇"
        case .random: return "随机"
        }
    }

    public static func parse(_ raw: String) -> PetRestReminderStyle {
        PetRestReminderStyle(rawValue: raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) ?? .random
    }

    /// Resolves `.random` deterministically by alternating (starting with `.tsundere` on sequence 0,
    /// then `.gentle`, etc.) so both animations appear naturally without long streaks.
    public func resolvedConcrete(sequence: Int) -> PetRestReminderStyle {
        switch self {
        case .gentle: return .gentle
        case .tsundere: return .tsundere
        case .random: return (abs(sequence) % 2 == 0) ? .tsundere : .gentle
        }
    }

    public var extraActionId: String {
        switch self {
        case .tsundere: return PetRestReminderScheduler.tsundereActionId
        case .gentle, .random: return PetRestReminderScheduler.defaultActionId
        }
    }

    public var statusTone: PetStatusTone {
        switch self {
        case .tsundere: return .restTsundere
        case .gentle, .random: return .rest
        }
    }
}

/// Deterministic periodic rest-reminder scheduler for the desktop companion pet.
///
/// Tracks continuous work sessions between reminders, automatically resets when the user
/// takes a real break (system idle >= `inactivityResetSeconds` or wake from sleep), defers
/// politely while busy (dragging / drop-targeting / active meeting recording), and supports
/// manual reset, snooze, and live interval reconfiguration without spurious immediate firing.
public struct PetRestReminderScheduler: Equatable, Sendable {
    public static let defaultActionId = "rest-reminder"
    public static let tsundereActionId = "rest-reminder-tsundere"
    public static let defaultInactivityResetSeconds: TimeInterval = 5 * 60
    public static let presetIntervalMinutes: [Int] = [15, 25, 30, 45, 60, 90, 120]

    public static func isRestActionId(_ id: String) -> Bool {
        let clean = id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return clean == defaultActionId || clean == tsundereActionId
    }

    public static func style(forActionId id: String) -> PetRestReminderStyle? {
        switch id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case defaultActionId: return .gentle
        case tsundereActionId: return .tsundere
        default: return nil
        }
    }

    /// Formats remaining countdown seconds as compact `MM:SS` (or `H:MM:SS` when >= 1 hour).
    public static func formatCountdown(seconds: TimeInterval) -> String {
        let total = max(0, Int(ceil(seconds)))
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        if h > 0 {
            return String(format: "%d:%02d:%02d", h, m, s)
        }
        return String(format: "%02d:%02d", m, s)
    }

    public private(set) var enabled: Bool
    public private(set) var intervalMinutes: Int
    public let inactivityResetSeconds: TimeInterval
    public private(set) var nextReminderAt: TimeInterval?
    public private(set) var isDeferred: Bool = false
    public private(set) var reminderCount: Int = 0
    private var wasAwayForBreak: Bool = false

    public var intervalSeconds: TimeInterval {
        TimeInterval(intervalMinutes) * 60.0
    }

    public init(
        enabled: Bool = true,
        intervalMinutes: Int = ClipperConfig.defaultPetRestReminderIntervalMinutes,
        inactivityResetSeconds: TimeInterval = defaultInactivityResetSeconds
    ) {
        self.enabled = enabled
        self.intervalMinutes = ClipperConfig.clampRestReminderIntervalMinutes(intervalMinutes)
        self.inactivityResetSeconds = max(60.0, inactivityResetSeconds)
    }

    /// Applies updated user preferences. Changing the interval resets the countdown cleanly;
    /// re-applying identical values preserves the running countdown untouched.
    public mutating func configure(enabled nextEnabled: Bool, intervalMinutes nextMinutes: Int, now: TimeInterval) {
        let clamped = ClipperConfig.clampRestReminderIntervalMinutes(nextMinutes)
        let changedEnabled = (nextEnabled != enabled)
        let changedInterval = (clamped != intervalMinutes)
        enabled = nextEnabled
        intervalMinutes = clamped
        if !enabled {
            nextReminderAt = nil
            isDeferred = false
            wasAwayForBreak = false
        } else if changedEnabled || changedInterval || nextReminderAt == nil {
            nextReminderAt = now + intervalSeconds
            isDeferred = false
            wasAwayForBreak = false
        }
    }

    /// Resets the countdown to a full interval starting from `now` (e.g. after acknowledging
    /// a break reminder, waking from macOS sleep, or clicking "重置休息计时").
    public mutating func reset(now: TimeInterval) {
        isDeferred = false
        wasAwayForBreak = false
        nextReminderAt = enabled ? (now + intervalSeconds) : nil
    }

    /// Snoozes the next reminder by `minutes` from `now` (clamped to 1...60).
    public mutating func snooze(minutes: Int = 5, now: TimeInterval) {
        guard enabled else { return }
        let clamped = min(60, max(1, minutes))
        isDeferred = false
        wasAwayForBreak = false
        nextReminderAt = now + TimeInterval(clamped) * 60.0
    }

    /// Remaining seconds until the next reminder (`0` when due/deferred, `nil` when disabled).
    public func remainingSeconds(now: TimeInterval) -> TimeInterval? {
        guard enabled, let target = nextReminderAt else { return nil }
        return max(0, target - now)
    }

    /// Evaluates whether a rest reminder should fire at `now`.
    ///
    /// - Parameters:
    ///   - now: Monotonic uptime seconds.
    ///   - userIdleSeconds: Seconds since last keyboard/mouse input (`nil` if unavailable).
    ///   - canTriggerNow: False while dragging, drop-targeting, or actively recording a meeting.
    /// - Returns: `true` exactly once when a reminder should fire (and advances `nextReminderAt`).
    public mutating func evaluate(
        now: TimeInterval,
        userIdleSeconds: TimeInterval? = nil,
        canTriggerNow: Bool = true
    ) -> Bool {
        guard enabled else {
            nextReminderAt = nil
            isDeferred = false
            return false
        }

        if nextReminderAt == nil {
            nextReminderAt = now + intervalSeconds
            return false
        }

        // If the user has stepped away for at least `inactivityResetSeconds` (default 5 min),
        // treat that as a genuine break and hold the timer fresh until they return.
        if let idle = userIdleSeconds, idle >= inactivityResetSeconds {
            wasAwayForBreak = true
            isDeferred = false
            nextReminderAt = now + intervalSeconds
            return false
        }
        if wasAwayForBreak {
            wasAwayForBreak = false
            isDeferred = false
            nextReminderAt = now + intervalSeconds
            return false
        }

        guard let target = nextReminderAt, now >= target else {
            return false
        }

        guard canTriggerNow else {
            isDeferred = true
            return false
        }

        isDeferred = false
        reminderCount += 1
        nextReminderAt = now + intervalSeconds
        return true
    }

    /// Friendly or tsundere rotating 乐正绫 reminder copy shown in the dialogue speech bubble.
    public static func reminderMessage(
        intervalMinutes: Int,
        style: PetRestReminderStyle = .gentle,
        sequence: Int = 0
    ) -> String {
        let mins = ClipperConfig.clampRestReminderIntervalMinutes(intervalMinutes)
        let concrete = style.resolvedConcrete(sequence: sequence)
        let templates: [String]
        switch concrete {
        case .tsundere:
            templates = [
                "💢 喂！都盯了 \(mins) 分钟屏幕了，还不快去休息！才、才不是担心你呢！",
                "😤 哼！已经连续忙了 \(mins) 分钟啦，本小姐命令你立刻起身喝口水！",
                "👉 不许再硬撑了！满 \(mins) 分钟就该歇一会儿，累坏了我可不管哦！",
            ]
        case .gentle, .random:
            templates = [
                "☕ 已经专注 \(mins) 分钟啦，喝口水歇一会儿吧~",
                "🍵 连续工作 \(mins) 分钟咯，起来伸个懒腰护护眼吧~",
                "✨ 专注满 \(mins) 分钟啦！休息一下再继续更高效哦~",
            ]
        }
        let idx = abs(sequence) % templates.count
        return templates[idx]
    }

    public static func acknowledgeMessage(style: PetRestReminderStyle) -> String {
        switch style {
        case .tsundere:
            return "哼，算你听话…好好歇一会儿再回来哦！"
        case .gentle, .random:
            return "✓ 好的，好好休息一下吧~"
        }
    }

    public static let presetBreakDurationMinutes: [Int] = [1, 3, 5, 10, 15]

    /// Resolves which concrete animation & visual tone to play once the pet arrives at center stage.
    ///
    /// - `"auto"` follows `style` (`tsundere` -> `rest-reminder-tsundere`, `gentle` -> `rest-reminder`,
    ///   `random` -> alternating), falling back cleanly to default rest-reminder or `.waving`.
    /// - Any specific non-docked extra action ID (e.g. `sing-dance`, `play-guitar`, `write-song`) or
    ///   standard `PetAnimationState` raw value (e.g. `waving`, `jumping`) plays that exact action.
    public static func resolveAggressiveAction(
        configuredAction: String,
        style: PetRestReminderStyle,
        sequence: Int,
        pet: PetPackage?
    ) -> (choice: PetCenterStageActionChoice, resolvedStyle: PetRestReminderStyle, tone: PetStatusTone) {
        let clean = ClipperConfig.normalizeRestAggressiveAction(configuredAction)
        let concreteStyle = style.resolvedConcrete(sequence: sequence)

        if clean != ClipperConfig.defaultPetRestAggressiveAction {
            if let extra = pet?.extraAction(id: clean), extra.dockEdge == .none {
                let explicitStyle = Self.style(forActionId: extra.id) ?? concreteStyle
                let tone = Self.style(forActionId: extra.id)?.statusTone ?? concreteStyle.statusTone
                return (.extra(extra), explicitStyle, tone)
            }
            if let std = PetAnimationState(rawValue: clean) {
                return (.standard(std), concreteStyle, concreteStyle.statusTone)
            }
        }

        let primaryId = concreteStyle.extraActionId
        if let primaryExtra = pet?.extraAction(id: primaryId), primaryExtra.dockEdge == .none {
            return (.extra(primaryExtra), concreteStyle, concreteStyle.statusTone)
        }
        if primaryId != defaultActionId,
           let fallbackExtra = pet?.extraAction(id: defaultActionId), fallbackExtra.dockEdge == .none {
            return (.extra(fallbackExtra), .gentle, .rest)
        }
        return (.standard(.waving), concreteStyle, concreteStyle.statusTone)
    }

    public static func restGuidanceText(
        style: PetRestReminderStyle,
        actionChoice: PetCenterStageActionChoice,
        isPaused: Bool,
        isCompleted: Bool
    ) -> String {
        if isCompleted {
            switch style {
            case .tsundere:
                return "哼，休息够了吧？元气满满回去继续加油，不准再硬撑哦！"
            case .gentle, .random:
                return "✨ 休息完成！喝口水带着好状态继续专注吧~"
            }
        }
        if isPaused {
            return "倒计时已暂停 · 点「继续」恢复本次休息，或点「提前结束」返回工作"
        }
        if case .extra(let act) = actionChoice, !isRestActionId(act.id) {
            return "边看「\(act.label)」边放松一下吧 · 远眺 20 秒、舒展肩颈与双眼"
        }
        switch style {
        case .tsundere:
            return "本小姐就在这儿盯着你！快起身喝口水、眺望远处活动下肩颈~"
        case .gentle, .random:
            return "建议起身喝口水、眺望远处 20 秒，让眼睛和肩颈彻底放松一下"
        }
    }
}

/// Delivery mode for periodic rest reminders: subtle in-place bubble vs aggressive center-stage popup.
public enum PetRestReminderMode: String, CaseIterable, Codable, Equatable, Sendable {
    case bubble
    case aggressive

    public var label: String {
        switch self {
        case .bubble: return "轻量气泡"
        case .aggressive: return "居中督促"
        }
    }

    public var shortLabel: String {
        switch self {
        case .bubble: return "轻量"
        case .aggressive: return "居中"
        }
    }

    public static func parse(_ raw: String) -> PetRestReminderMode {
        PetRestReminderMode(rawValue: ClipperConfig.normalizeRestReminderMode(raw)) ?? .bubble
    }
}

/// Concrete animation action performed by the pet once she arrives at center stage.
public enum PetCenterStageActionChoice: Equatable, Sendable {
    case extra(PetExtraAction)
    case standard(PetAnimationState)

    public var actionId: String {
        switch self {
        case .extra(let act): return act.id
        case .standard(let state): return state.rawValue
        }
    }

    public var displayLabel: String {
        switch self {
        case .extra(let act): return act.label
        case .standard(let state):
            switch state {
            case .waving: return "挥手打招呼"
            case .jumping: return "开心跳"
            case .running: return "活力冲刺"
            case .review: return "认真检查"
            case .waiting: return "期待等待"
            case .failed: return "嘟嘴抗议"
            default: return state.rawValue
            }
        }
    }
}

/// Phase lifecycle for the aggressive center-stage rest choreography.
public enum PetCenterStagePhase: String, Equatable, Sendable {
    case idle
    case detaching
    case entering
    case presenting
    case completed
    case returning
}

/// Pure screen-space layout placing the enlarged pet standing right atop the centered rest popup card.
public struct PetCenterStageLayout: Equatable, Sendable {
    public static let defaultHeroScale: CGFloat = 1.32

    public let cardFrame: CGRect
    public let petTargetAnchor: CGPoint
    public let heroScale: CGFloat

    public init(cardFrame: CGRect, petTargetAnchor: CGPoint, heroScale: CGFloat) {
        self.cardFrame = cardFrame
        self.petTargetAnchor = petTargetAnchor
        self.heroScale = heroScale
    }

    public static func compute(
        visibleFrame: CGRect,
        petBaseSize: CGSize,
        cardSize: CGSize,
        heroScale: CGFloat = defaultHeroScale,
        cardOverlap: CGFloat = 8.0,
        screenMargin: CGFloat = 16.0
    ) -> PetCenterStageLayout {
        let clampedScale = max(1.0, min(1.6, heroScale))
        let heroPetH = petBaseSize.height * clampedScale
        let combinedH = cardSize.height + heroPetH - cardOverlap

        let rawBottom = visibleFrame.midY - combinedH * 0.5
        let minBottom = visibleFrame.minY + screenMargin
        let maxBottom = max(minBottom, visibleFrame.maxY - screenMargin - combinedH)
        let cardY = min(max(minBottom, rawBottom), maxBottom).rounded()

        let rawX = visibleFrame.midX - cardSize.width * 0.5
        let minX = visibleFrame.minX + screenMargin
        let maxX = max(minX, visibleFrame.maxX - screenMargin - cardSize.width)
        let cardX = min(max(minX, rawX), maxX).rounded()

        let cardFrame = CGRect(x: cardX, y: cardY, width: cardSize.width, height: cardSize.height)
        let petAnchor = CGPoint(
            x: cardFrame.midX.rounded(),
            y: (cardFrame.maxY - cardOverlap).rounded()
        )
        return PetCenterStageLayout(cardFrame: cardFrame, petTargetAnchor: petAnchor, heroScale: clampedScale)
    }
}

/// Single-tick output from `PetCenterStageChoreographer.step(dt:)`.
public struct PetCenterStageStepOutput: Equatable, Sendable {
    public let phase: PetCenterStagePhase
    public let anchor: CGPoint
    public let scale: CGFloat
    /// Non-nil during transition/completion phases; `nil` during `.presenting` so the configured reminder action plays.
    public let motionSprite: PetAnimationState?
    public let liftProgress: CGFloat
    public let spotlightAlpha: CGFloat
    public let breakRemainingSeconds: TimeInterval
    public let breakTotalSeconds: TimeInterval
    public let breakProgress: Double
    public let isPaused: Bool
    public let isCompleted: Bool
    public let autoReturnRemainingSeconds: TimeInterval
    public let didJustArriveAtCenter: Bool
    public let didJustCompleteBreak: Bool
    public let didJustBeginReturn: Bool
    public let didJustFinishReturn: Bool
}

/// Pure, deterministic choreography & break-countdown state machine for aggressive center-stage rest reminders:
/// 1. `.detaching`: If clinging to a screen edge, hops cleanly inward off the bezel.
/// 2. `.entering`: Sprints across the desktop along a curved arc (`running-left`/`running-right`) while scaling up,
///    then performs a hero leap (`jumping`) landing right atop the center-stage rest popup card.
/// 3. `.presenting`: Stands enlarged at center stage performing the specified reminder action while counting down
///    the configured break duration (supports pause, live duration switching, +1 min extension, snooze, early skip).
/// 4. `.completed`: Celebratory hop + wave with brief auto-return countdown once the break hits 00:00.
/// 5. `.returning`: Smoothly scales back down and sprints/hops home to her exact pre-reminder spot & edge-dock state.
public struct PetCenterStageChoreographer: Equatable, Sendable {
    public static let defaultAutoReturnDelay: TimeInterval = 4.0

    public private(set) var phase: PetCenterStagePhase = .idle
    public private(set) var originAnchor: CGPoint = .zero
    public private(set) var originDockedEdge: PetDockedEdge = .none
    public private(set) var targetAnchor: CGPoint = .zero
    public private(set) var currentAnchor: CGPoint = .zero
    public private(set) var currentScale: CGFloat = 1.0
    public private(set) var heroScale: CGFloat = PetCenterStageLayout.defaultHeroScale
    public private(set) var breakTotalSeconds: TimeInterval = TimeInterval(ClipperConfig.defaultPetRestBreakDurationMinutes * 60)
    public private(set) var breakRemainingSeconds: TimeInterval = 0
    public private(set) var isPaused: Bool = false
    public private(set) var isPreview: Bool = false
    public private(set) var snoozeMinutesOnReturn: Int? = nil
    public let autoReturnDelay: TimeInterval

    private var segmentStartAnchor: CGPoint = .zero
    private var segmentStartScale: CGFloat = 1.0
    private var phaseElapsed: TimeInterval = 0
    private var phaseDuration: TimeInterval = 0.6

    public init(autoReturnDelay: TimeInterval = defaultAutoReturnDelay) {
        self.autoReturnDelay = max(0.5, autoReturnDelay)
    }

    public var isActive: Bool { phase != .idle }

    public var isShowingPopup: Bool { phase == .presenting || phase == .completed }

    public var needsHighFrameRate: Bool {
        phase == .detaching || phase == .entering || phase == .returning
    }

    public var breakProgress: Double {
        guard breakTotalSeconds > 0 else { return phase == .completed ? 1.0 : 0.0 }
        let ratio = 1.0 - (breakRemainingSeconds / breakTotalSeconds)
        return max(0.0, min(1.0, ratio))
    }

    public mutating func begin(
        originAnchor: CGPoint,
        originDockedEdge: PetDockedEdge,
        targetAnchor: CGPoint,
        heroScale: CGFloat = PetCenterStageLayout.defaultHeroScale,
        breakDurationSeconds: TimeInterval,
        isPreview: Bool
    ) {
        let clampedBreak = max(1.0, min(3600.0, breakDurationSeconds))
        let clampedScale = max(1.0, min(1.6, heroScale))

        // Preserve original home coordinates if re-triggered while already away from home.
        if phase == .idle {
            self.originAnchor = originAnchor
            self.originDockedEdge = originDockedEdge
            self.currentAnchor = originAnchor
            self.currentScale = 1.0
        }

        self.targetAnchor = targetAnchor
        self.heroScale = clampedScale
        self.breakTotalSeconds = clampedBreak
        self.breakRemainingSeconds = clampedBreak
        self.isPaused = false
        self.isPreview = isPreview
        self.snoozeMinutesOnReturn = nil
        self.phaseElapsed = 0

        if phase == .presenting || phase == .completed {
            self.currentAnchor = targetAnchor
            self.currentScale = clampedScale
            self.phase = .presenting
            return
        }

        if phase == .idle && originDockedEdge != .none {
            self.phase = .detaching
            self.segmentStartAnchor = originAnchor
            self.segmentStartScale = 1.0
            self.phaseDuration = 0.28
        } else {
            startEnteringSegment(from: currentAnchor, scale: currentScale)
        }
    }

    public mutating func setBreakDuration(seconds: TimeInterval) {
        guard isActive else { return }
        let clamped = max(1.0, min(3600.0, seconds))
        breakTotalSeconds = clamped
        breakRemainingSeconds = clamped
        if phase == .completed {
            phase = .presenting
            phaseElapsed = 0
            isPaused = false
        }
    }

    public mutating func extendBreak(bySeconds delta: TimeInterval) {
        guard isActive, delta > 0 else { return }
        if phase == .completed {
            let added = max(1.0, min(3600.0, delta))
            breakTotalSeconds = max(breakTotalSeconds, added)
            breakRemainingSeconds = added
            phase = .presenting
            phaseElapsed = 0
            isPaused = false
            return
        }
        let nextRem = min(3600.0, breakRemainingSeconds + delta)
        breakRemainingSeconds = nextRem
        if nextRem > breakTotalSeconds {
            breakTotalSeconds = nextRem
        }
    }

    public mutating func togglePause() {
        guard phase == .presenting else { return }
        isPaused.toggle()
    }

    public mutating func setPaused(_ paused: Bool) {
        guard phase == .presenting else { return }
        isPaused = paused
    }

    public mutating func beginReturn(snoozeMinutes: Int? = nil) {
        guard phase != .idle && phase != .returning else {
            if let s = snoozeMinutes {
                snoozeMinutesOnReturn = min(60, max(1, s))
            }
            return
        }
        if let s = snoozeMinutes {
            snoozeMinutesOnReturn = min(60, max(1, s))
        }
        startReturningSegment(from: currentAnchor, scale: currentScale)
    }

    public mutating func cancelImmediately() {
        phase = .idle
        phaseElapsed = 0
        currentScale = 1.0
        isPaused = false
        snoozeMinutesOnReturn = nil
    }

    private mutating func startEnteringSegment(from start: CGPoint, scale: CGFloat) {
        phase = .entering
        segmentStartAnchor = start
        segmentStartScale = scale
        phaseElapsed = 0
        let dist = hypot(targetAnchor.x - start.x, targetAnchor.y - start.y)
        if dist < 28.0 {
            phaseDuration = 0.42
        } else {
            phaseDuration = min(1.02, max(0.56, 0.46 + Double(dist) / 1100.0))
        }
    }

    private mutating func startReturningSegment(from start: CGPoint, scale: CGFloat) {
        phase = .returning
        segmentStartAnchor = start
        segmentStartScale = scale
        phaseElapsed = 0
        let dist = hypot(originAnchor.x - start.x, originAnchor.y - start.y)
        if dist < 28.0 {
            phaseDuration = 0.34
        } else {
            phaseDuration = min(0.88, max(0.46, 0.40 + Double(dist) / 1200.0))
        }
    }

    private static func lerp(_ a: CGFloat, _ b: CGFloat, _ t: CGFloat) -> CGFloat {
        a + (b - a) * t
    }

    private static func easeInOutCubic(_ t: CGFloat) -> CGFloat {
        t < 0.5 ? (4 * t * t * t) : (1 - pow(-2 * t + 2, 3) / 2)
    }

    private static func easeOutQuad(_ t: CGFloat) -> CGFloat {
        1 - (1 - t) * (1 - t)
    }

    private static func easeOutBack(_ t: CGFloat, overshoot: CGFloat = 1.15) -> CGFloat {
        let c3 = overshoot + 1.0
        let x = t - 1.0
        return 1.0 + c3 * x * x * x + overshoot * x * x
    }

    @discardableResult
    public mutating func step(dt rawDt: TimeInterval) -> PetCenterStageStepOutput {
        let dt = max(0, min(0.25, rawDt))
        let clockDt = max(0, min(5.0, rawDt))
        var didArrive = false
        var didComplete = false
        var didBeginReturn = false
        var didFinishReturn = false
        var motionSprite: PetAnimationState? = nil
        var liftProgress: CGFloat = 0
        var spotlightAlpha: CGFloat = 0

        switch phase {
        case .idle:
            return PetCenterStageStepOutput(
                phase: .idle,
                anchor: currentAnchor,
                scale: 1.0,
                motionSprite: nil,
                liftProgress: 0,
                spotlightAlpha: 0,
                breakRemainingSeconds: 0,
                breakTotalSeconds: breakTotalSeconds,
                breakProgress: 0,
                isPaused: false,
                isCompleted: false,
                autoReturnRemainingSeconds: 0,
                didJustArriveAtCenter: false,
                didJustCompleteBreak: false,
                didJustBeginReturn: false,
                didJustFinishReturn: false
            )

        case .detaching:
            phaseElapsed += dt
            let u = CGFloat(min(1.0, phaseElapsed / max(0.05, phaseDuration)))
            let detachDx: CGFloat = (originDockedEdge == .right) ? -58.0 : 58.0
            let dest = CGPoint(x: segmentStartAnchor.x + detachDx, y: segmentStartAnchor.y)
            let eased = Self.easeOutQuad(u)
            let arc = sin(u * .pi) * 32.0
            currentAnchor = CGPoint(
                x: Self.lerp(segmentStartAnchor.x, dest.x, eased),
                y: segmentStartAnchor.y + arc
            )
            currentScale = Self.lerp(1.0, 1.06, u)
            motionSprite = .jumping
            liftProgress = sin(u * .pi)
            spotlightAlpha = 0

            if u >= 1.0 {
                currentAnchor = dest
                currentScale = 1.06
                startEnteringSegment(from: dest, scale: 1.06)
                let dx = targetAnchor.x - dest.x
                motionSprite = (abs(dx) < 8) ? .jumping : (dx >= 0 ? .runningRight : .runningLeft)
            }

        case .entering:
            phaseElapsed += dt
            let u = CGFloat(min(1.0, phaseElapsed / max(0.05, phaseDuration)))
            let dx = targetAnchor.x - segmentStartAnchor.x
            let dy = targetAnchor.y - segmentStartAnchor.y
            let dist = hypot(dx, dy)

            if dist < 28.0 {
                let p = Self.easeInOutCubic(u)
                let arc = sin(u * .pi) * 44.0
                currentAnchor = CGPoint(
                    x: Self.lerp(segmentStartAnchor.x, targetAnchor.x, p),
                    y: Self.lerp(segmentStartAnchor.y, targetAnchor.y, p) + arc
                )
                currentScale = Self.lerp(segmentStartScale, heroScale, Self.easeOutBack(u, overshoot: 0.9))
                motionSprite = .jumping
                liftProgress = sin(u * .pi)
                spotlightAlpha = u * 0.85
            } else {
                let sprintSplit: CGFloat = 0.72
                let p = Self.easeInOutCubic(u)
                let baseX = Self.lerp(segmentStartAnchor.x, targetAnchor.x, p)
                let baseY = Self.lerp(segmentStartAnchor.y, targetAnchor.y, p)
                let midScale = 1.0 + (heroScale - 1.0) * 0.62

                if u < sprintSplit {
                    let su = u / sprintSplit
                    let curveArc = sin(su * .pi) * min(44.0, 16.0 + dist * 0.05)
                    let strideBounce = abs(sin(su * .pi * 3.0)) * 5.0
                    currentAnchor = CGPoint(x: baseX, y: baseY + curveArc + strideBounce)
                    currentScale = Self.lerp(segmentStartScale, midScale, su)
                    motionSprite = (dx >= 0) ? .runningRight : .runningLeft
                    liftProgress = 0.14
                    spotlightAlpha = su * 0.30
                } else {
                    let lu = (u - sprintSplit) / (1.0 - sprintSplit)
                    let leapArc = sin(lu * .pi) * 46.0
                    currentAnchor = CGPoint(x: baseX, y: baseY + leapArc)
                    currentScale = Self.lerp(midScale, heroScale, Self.easeOutBack(lu, overshoot: 1.15))
                    motionSprite = .jumping
                    liftProgress = sin(lu * .pi)
                    spotlightAlpha = 0.30 + lu * 0.70
                }
            }

            if u >= 1.0 {
                currentAnchor = targetAnchor
                currentScale = heroScale
                phase = .presenting
                phaseElapsed = 0
                didArrive = true
                motionSprite = nil
                liftProgress = 0
                spotlightAlpha = 1.0
            }

        case .presenting:
            currentAnchor = targetAnchor
            currentScale = heroScale
            motionSprite = nil
            liftProgress = 0
            spotlightAlpha = 1.0
            if !isPaused {
                breakRemainingSeconds = max(0, breakRemainingSeconds - clockDt)
                if breakRemainingSeconds <= 0 {
                    phase = .completed
                    phaseElapsed = 0
                    didComplete = true
                    motionSprite = .jumping
                }
            }

        case .completed:
            phaseElapsed += clockDt
            currentAnchor = targetAnchor
            currentScale = heroScale
            motionSprite = (phaseElapsed < 1.8) ? .jumping : .waving
            liftProgress = 0
            spotlightAlpha = 1.0
            if phaseElapsed >= autoReturnDelay {
                didBeginReturn = true
                startReturningSegment(from: currentAnchor, scale: currentScale)
            }

        case .returning:
            phaseElapsed += dt
            let u = CGFloat(min(1.0, phaseElapsed / max(0.05, phaseDuration)))
            let dx = originAnchor.x - segmentStartAnchor.x
            let dy = originAnchor.y - segmentStartAnchor.y
            let dist = hypot(dx, dy)
            let p = Self.easeInOutCubic(u)
            let arc = sin(u * .pi) * min(38.0, 14.0 + dist * 0.04)
            currentAnchor = CGPoint(
                x: Self.lerp(segmentStartAnchor.x, originAnchor.x, p),
                y: Self.lerp(segmentStartAnchor.y, originAnchor.y, p) + arc
            )
            currentScale = Self.lerp(segmentStartScale, 1.0, Self.easeOutQuad(u))
            if dist < 28.0 || (originDockedEdge != .none && u >= 0.72) {
                motionSprite = .jumping
                liftProgress = sin(u * .pi)
            } else {
                motionSprite = (dx >= 0) ? .runningRight : .runningLeft
                liftProgress = 0.14
            }
            spotlightAlpha = max(0, 1.0 - u * 1.6)

            if u >= 1.0 {
                currentAnchor = originAnchor
                currentScale = 1.0
                phase = .idle
                phaseElapsed = 0
                didFinishReturn = true
                motionSprite = nil
                liftProgress = 0
                spotlightAlpha = 0
            }
        }

        let autoReturnRem: TimeInterval = (phase == .completed)
            ? max(0, autoReturnDelay - phaseElapsed)
            : 0

        return PetCenterStageStepOutput(
            phase: phase,
            anchor: currentAnchor,
            scale: currentScale,
            motionSprite: motionSprite,
            liftProgress: liftProgress,
            spotlightAlpha: spotlightAlpha,
            breakRemainingSeconds: breakRemainingSeconds,
            breakTotalSeconds: breakTotalSeconds,
            breakProgress: breakProgress,
            isPaused: isPaused,
            isCompleted: phase == .completed,
            autoReturnRemainingSeconds: autoReturnRem,
            didJustArriveAtCenter: didArrive,
            didJustCompleteBreak: didComplete,
            didJustBeginReturn: didBeginReturn,
            didJustFinishReturn: didFinishReturn
        )
    }
}
