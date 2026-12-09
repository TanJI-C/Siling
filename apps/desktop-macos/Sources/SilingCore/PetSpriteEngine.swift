import CoreGraphics
import Foundation

/// Source location where a Codex-compatible pet package was discovered.
public enum PetSourceKind: String, Codable, Equatable, Sendable {
    case bundled
    case userLibrary
    case codex
}

/// Codex V1/V2 `pet.json` manifest contract.
public struct PetManifest: Codable, Equatable, Sendable {
    public let id: String
    public let displayName: String
    public let description: String
    public let spriteVersionNumber: Int
    public let spritesheetPath: String

    public init(
        id: String,
        displayName: String,
        description: String = "",
        spriteVersionNumber: Int = 2,
        spritesheetPath: String = "spritesheet.webp"
    ) {
        self.id = id
        self.displayName = displayName
        self.description = description
        self.spriteVersionNumber = spriteVersionNumber
        self.spritesheetPath = spritesheetPath
    }

    private enum CodingKeys: String, CodingKey {
        case id, displayName, description, spriteVersionNumber, spritesheetPath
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
    }
}

/// Discovered pet package on disk (either bundled or custom user/Codex pet).
public struct PetPackage: Equatable, Sendable {
    public let manifest: PetManifest
    public let directoryURL: URL
    public let spritesheetURL: URL
    public let source: PetSourceKind

    public init(manifest: PetManifest, directoryURL: URL, spritesheetURL: URL, source: PetSourceKind) {
        self.manifest = manifest
        self.directoryURL = directoryURL
        self.spritesheetURL = spritesheetURL
        self.source = source
    }

    public var id: String { manifest.id }
    public var displayName: String { manifest.displayName }
    public var description: String { manifest.description }
    public var spriteVersionNumber: Int { manifest.spriteVersionNumber }
    public var supportsLookDirections: Bool { manifest.spriteVersionNumber >= 2 }

    public func toSummaryDict() -> [String: Any] {
        [
            "id": id,
            "displayName": displayName,
            "description": description,
            "spriteVersionNumber": spriteVersionNumber,
            "supportsLookDirections": supportsLookDirections,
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
        return PetPackage(
            manifest: manifest,
            directoryURL: canonicalDir,
            spritesheetURL: sheetURL,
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
    public let row: Int
    public let column: Int
    public let state: PetAnimationState
    public let isLooking: Bool
    public let lookDirectionIndex: Int?
    public let statusText: String
    public let statusTone: PetStatusTone
    public let jumpLiftProgress: CGFloat // 0 = grounded, >0 = airborne (used to soften contact shadow)

    public init(
        row: Int,
        column: Int,
        state: PetAnimationState,
        isLooking: Bool = false,
        lookDirectionIndex: Int? = nil,
        statusText: String = "",
        statusTone: PetStatusTone = .neutral,
        jumpLiftProgress: CGFloat = 0
    ) {
        self.row = row
        self.column = column
        self.state = state
        self.isLooking = isLooking
        self.lookDirectionIndex = lookDirectionIndex
        self.statusText = statusText
        self.statusTone = statusTone
        self.jumpLiftProgress = jumpLiftProgress
    }
}

/// Deterministic Codex-style pet animation & status state machine.
///
/// Priority order (highest -> lowest):
/// 1. Manual dragging (`running-left` / `running-right` on horizontal velocity)
/// 2. Drop-target hover (`waiting` expectant pose)
/// 3. Active one-shot reaction (`waving`, `jumping`, `failed`)
/// 4. Persistent live state (`waiting` approval > `failed` error > `running` agent/recording > `review` completed/mail/paused)
/// 5. Autonomous roam (`running-left` / `running-right`) when explicitly enabled
/// 6. V2 16-direction cursor gaze (`look` rows 9–10) when idle & mouse active outside deadzone
/// 7. Calm `idle` breathing/blinking loop
public struct PetStateController: Equatable, Sendable {
    private struct OneShotOverlay: Equatable, Sendable {
        let state: PetAnimationState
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
    public var roamDirection: Int = 0 // -1 left, 0 still, +1 right
    public var lookDirectionIndex: Int? = nil

    private var oneShot: OneShotOverlay? = nil
    private var activeState: PetAnimationState = .idle
    private var frameIndex: Int = 0
    private var frameElapsed: TimeInterval = 0

    public init() {}

    public mutating func triggerReaction(
        _ state: PetAnimationState,
        cycles: Int = 1,
        holdSeconds: TimeInterval = 0,
        statusText: String = "",
        statusTone: PetStatusTone = .neutral,
        now: TimeInterval
    ) {
        let holdUntil: TimeInterval? = holdSeconds > 0 ? (now + state.totalCycleDuration * Double(max(1, cycles)) + holdSeconds) : nil
        oneShot = OneShotOverlay(
            state: state,
            statusText: statusText,
            statusTone: statusTone,
            remainingCycles: max(1, cycles),
            holdUntil: holdUntil
        )
        activeState = state
        frameIndex = 0
        frameElapsed = 0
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
            if previousState != "review" || activity.updatedAtMs != previousUpdated {
                // Brief celebratory jump before settling into review pose if just finished a turn
                if previousState == "running" {
                    triggerReaction(.jumping, cycles: 1, statusText: activity.label, statusTone: .review, now: now)
                }
            }
        case "failed":
            agentActivityExpiresAt = now + failedDuration
            if previousState != "failed" || activity.updatedAtMs != previousUpdated {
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

    /// Resolves the desired animation state and optional status pill without advancing frame timers.
    public func resolvedState(now: TimeInterval) -> (state: PetAnimationState, statusText: String, statusTone: PetStatusTone) {
        if isDragging {
            if dragHorizontalVelocity < -22 {
                return (.runningLeft, "", .neutral)
            }
            if dragHorizontalVelocity > 22 {
                return (.runningRight, "", .neutral)
            }
            return (.idle, "", .neutral)
        }

        if isDropTargeted {
            return (.waiting, "松手剪藏", .waiting)
        }

        if let overlay = oneShot {
            return (overlay.state, overlay.statusText, overlay.statusTone)
        }

        // Check if timed agent review/failed state has expired
        let effectiveAgent: PetAgentActivity
        if let exp = agentActivityExpiresAt, now >= exp {
            effectiveAgent = .idle
        } else {
            effectiveAgent = agentActivity
        }

        // Priority: Waiting approval/input > Failed > Recording / Running > Review / Mail / Paused > Roam > Idle
        if effectiveAgent.state == "waiting" {
            let label = effectiveAgent.label.isEmpty ? "等待确认" : effectiveAgent.label
            return (.waiting, label, .waiting)
        }
        if effectiveAgent.state == "failed" {
            let label = effectiveAgent.label.isEmpty ? "任务出错" : effectiveAgent.label
            return (.failed, label, .failed)
        }
        if recordingState == .recording {
            return (.running, "", .recording)
        }
        if effectiveAgent.state == "running" {
            let label = effectiveAgent.label.isEmpty ? "Agent 工作中…" : effectiveAgent.label
            return (.running, label, .running)
        }
        if effectiveAgent.state == "review" {
            let label = effectiveAgent.label.isEmpty ? "已完成 · 待查看" : effectiveAgent.label
            return (.review, label, .review)
        }
        if recordingState == .paused {
            return (.waiting, "录音已暂停", .waiting)
        }
        if hasActiveMailAlert {
            return (.review, "", .review)
        }
        if roamDirection < 0 {
            return (.runningLeft, "", .neutral)
        }
        if roamDirection > 0 {
            return (.runningRight, "", .neutral)
        }
        return (.idle, "", .neutral)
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

        let resolved = resolvedState(now: now)
        if resolved.state != activeState {
            activeState = resolved.state
            frameIndex = 0
            frameElapsed = 0
        }

        let durations = activeState.frameDurations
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
                } else if var overlay = oneShot, overlay.state == activeState {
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
                        let nextResolved = resolvedState(now: now)
                        activeState = nextResolved.state
                        frameIndex = 0
                        frameElapsed = 0
                        break
                    }
                } else if activeState.loopsByDefault {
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
        let resolved = resolvedState(now: now)
        let state = resolved.state

        if state == .idle,
           supportsLookDirections,
           let dirIdx = lookDirectionIndex {
            let cell = PetLookCalculator.atlasCell(forDirectionIndex: dirIdx)
            return PetRenderFrame(
                row: cell.row,
                column: cell.column,
                state: .idle,
                isLooking: true,
                lookDirectionIndex: dirIdx,
                statusText: resolved.statusText,
                statusTone: resolved.statusTone,
                jumpLiftProgress: 0
            )
        }

        let clampedCol = max(0, min(state.frameCount - 1, frameIndex))
        let lift: CGFloat
        if state == .jumping {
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
            row: state.rowIndex,
            column: clampedCol,
            state: state,
            isLooking: false,
            lookDirectionIndex: nil,
            statusText: resolved.statusText,
            statusTone: resolved.statusTone,
            jumpLiftProgress: lift
        )
    }
}
