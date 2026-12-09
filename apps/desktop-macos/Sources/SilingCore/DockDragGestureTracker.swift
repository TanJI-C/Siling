import CoreGraphics
import Foundation

/// Policy governing short-press button actions vs long-press/movement dragging
/// on the macOS floating dock.
public struct DockPressDragPolicy: Equatable, Sendable {
    /// Hold duration (seconds) after which dragging takes priority over short-press actions.
    public var longPressDuration: TimeInterval

    /// Pointer travel distance (points) from press-down that immediately enters drag mode.
    public var dragDistanceThreshold: CGFloat

    public init(
        longPressDuration: TimeInterval = 0.24,
        dragDistanceThreshold: CGFloat = 5.0
    ) {
        self.longPressDuration = max(0.05, min(2.0, longPressDuration))
        self.dragDistanceThreshold = max(1.0, min(64.0, dragDistanceThreshold))
    }
}

public enum DockPressDragPhase: Equatable, Sendable {
    case idle
    case pendingAction
    case dragging
}

public enum DockPressDragUpdate: Equatable, Sendable {
    case unchanged
    case enteredDrag(windowOrigin: CGPoint)
    case moved(windowOrigin: CGPoint)
}

public enum DockPressDragOutcome: Equatable, Sendable {
    case none
    case triggerShortPressAction
    case finishedDrag(windowOrigin: CGPoint)
}

/// Pure, deterministic state machine that resolves a press on the floating dock into
/// either a short-press button action or a window drag (triggered by long-press or movement).
public struct DockDragGestureTracker: Equatable, Sendable {
    private static let timeEpsilon: TimeInterval = 1e-6
    private static let distanceEpsilon: CGFloat = 1e-6

    public let policy: DockPressDragPolicy
    public private(set) var phase: DockPressDragPhase = .idle
    public private(set) var hasActionTarget: Bool = false
    public private(set) var pressDownPoint: CGPoint = .zero
    public private(set) var initialWindowOrigin: CGPoint = .zero
    public private(set) var pressDownTime: TimeInterval = 0

    public init(policy: DockPressDragPolicy = DockPressDragPolicy()) {
        self.policy = policy
    }

    /// Starts tracking a primary mouse button press.
    /// When `hasActionTarget` is `false` (non-interactive dock background), enters `.dragging` immediately.
    @discardableResult
    public mutating func beginPress(
        at cursorPoint: CGPoint,
        windowOrigin: CGPoint,
        timestamp: TimeInterval,
        hasActionTarget: Bool
    ) -> DockPressDragUpdate {
        self.pressDownPoint = cursorPoint
        self.initialWindowOrigin = windowOrigin
        self.pressDownTime = timestamp
        self.hasActionTarget = hasActionTarget

        if !hasActionTarget {
            self.phase = .dragging
            return .enteredDrag(windowOrigin: windowOrigin)
        }
        self.phase = .pendingAction
        return .unchanged
    }

    /// Promotes a pending press into `.dragging` once the long-press hold threshold elapses.
    public mutating func handleTick(
        at cursorPoint: CGPoint,
        timestamp: TimeInterval
    ) -> DockPressDragUpdate {
        guard phase == .pendingAction else { return .unchanged }
        let elapsed = max(0, timestamp - pressDownTime)
        if elapsed + Self.timeEpsilon >= policy.longPressDuration {
            phase = .dragging
            return .enteredDrag(windowOrigin: windowOrigin(forCursor: cursorPoint))
        }
        return .unchanged
    }

    /// Processes pointer drag movement while the primary mouse button remains held.
    public mutating func handleDrag(
        to cursorPoint: CGPoint,
        timestamp: TimeInterval
    ) -> DockPressDragUpdate {
        switch phase {
        case .idle:
            return .unchanged
        case .pendingAction:
            let elapsed = max(0, timestamp - pressDownTime)
            let distance = hypot(cursorPoint.x - pressDownPoint.x, cursorPoint.y - pressDownPoint.y)
            if elapsed + Self.timeEpsilon >= policy.longPressDuration
                || distance + Self.distanceEpsilon >= policy.dragDistanceThreshold {
                phase = .dragging
                return .enteredDrag(windowOrigin: windowOrigin(forCursor: cursorPoint))
            }
            return .unchanged
        case .dragging:
            return .moved(windowOrigin: windowOrigin(forCursor: cursorPoint))
        }
    }

    /// Completes the gesture on mouse-up and resets state to `.idle`.
    public mutating func handleRelease(
        at cursorPoint: CGPoint,
        timestamp: TimeInterval
    ) -> DockPressDragOutcome {
        defer { reset() }
        switch phase {
        case .idle:
            return .none
        case .dragging:
            return .finishedDrag(windowOrigin: windowOrigin(forCursor: cursorPoint))
        case .pendingAction:
            let elapsed = max(0, timestamp - pressDownTime)
            let distance = hypot(cursorPoint.x - pressDownPoint.x, cursorPoint.y - pressDownPoint.y)
            if elapsed + Self.timeEpsilon >= policy.longPressDuration
                || distance + Self.distanceEpsilon >= policy.dragDistanceThreshold {
                return .finishedDrag(windowOrigin: windowOrigin(forCursor: cursorPoint))
            }
            return hasActionTarget ? .triggerShortPressAction : .none
        }
    }

    /// Cancels an active press/drag (e.g. Escape key). Returns the original window origin
    /// if the dock was actively being dragged so callers can restore it.
    public mutating func cancel() -> CGPoint? {
        let restoreOrigin = (phase == .dragging) ? initialWindowOrigin : nil
        reset()
        return restoreOrigin
    }

    public mutating func reset() {
        phase = .idle
        hasActionTarget = false
        pressDownPoint = .zero
        initialWindowOrigin = .zero
        pressDownTime = 0
    }

    public func windowOrigin(forCursor cursorPoint: CGPoint) -> CGPoint {
        CGPoint(
            x: initialWindowOrigin.x + (cursorPoint.x - pressDownPoint.x),
            y: initialWindowOrigin.y + (cursorPoint.y - pressDownPoint.y)
        )
    }

    /// Remaining seconds until the long-press drag threshold triggers while `.pendingAction`.
    public func remainingLongPressInterval(at timestamp: TimeInterval) -> TimeInterval? {
        guard phase == .pendingAction else { return nil }
        let elapsed = max(0, timestamp - pressDownTime)
        return max(0, policy.longPressDuration - elapsed)
    }
}
