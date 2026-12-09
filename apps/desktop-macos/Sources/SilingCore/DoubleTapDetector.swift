import Foundation

public enum DoubleTapTrigger: Equatable, Sendable {
    case none
    case doubleCommandC
    case doubleCommandX
}

/// Pure, deterministic state machine detecting quick double-taps of Cmd+C or Cmd+X.
/// Ignores key auto-repeat, ignores extra modifier keys, and resets after firing so a 3rd tap never double-fires.
public final class DoubleTapDetector: @unchecked Sendable {
    public static let keyCodeC: UInt16 = 8
    public static let keyCodeX: UInt16 = 7

    private let lock = NSLock()
    private var thresholdSeconds: TimeInterval
    private var lastCTimestamp: TimeInterval?
    private var lastXTimestamp: TimeInterval?

    public init(thresholdMs: Int = 420) {
        self.thresholdSeconds = max(0.18, min(1.0, Double(thresholdMs) / 1000.0))
    }

    public func updateThreshold(ms: Int) {
        lock.withLock {
            self.thresholdSeconds = max(0.18, min(1.0, Double(ms) / 1000.0))
        }
    }

    public func reset() {
        lock.withLock {
            lastCTimestamp = nil
            lastXTimestamp = nil
        }
    }

    /// Processes a single keyDown event.
    /// - Parameters:
    ///   - keyCode: macOS virtual key code (`8` for C, `7` for X).
    ///   - commandOnly: `true` iff Command is held and Option/Control/Shift are NOT held.
    ///   - isAutoRepeat: `true` if the key is being held down continuously.
    ///   - timestamp: monotonic timestamp in seconds.
    public func handleKeyDown(
        keyCode: UInt16,
        commandOnly: Bool,
        isAutoRepeat: Bool,
        timestamp: TimeInterval
    ) -> DoubleTapTrigger {
        lock.withLock {
            if isAutoRepeat {
                return .none
            }
            guard commandOnly else {
                lastCTimestamp = nil
                lastXTimestamp = nil
                return .none
            }

            if keyCode == Self.keyCodeC {
                lastXTimestamp = nil
                if let prev = lastCTimestamp, timestamp >= prev, (timestamp - prev) <= thresholdSeconds {
                    lastCTimestamp = nil
                    return .doubleCommandC
                }
                lastCTimestamp = timestamp
                return .none
            }

            if keyCode == Self.keyCodeX {
                lastCTimestamp = nil
                if let prev = lastXTimestamp, timestamp >= prev, (timestamp - prev) <= thresholdSeconds {
                    lastXTimestamp = nil
                    return .doubleCommandX
                }
                lastXTimestamp = timestamp
                return .none
            }

            lastCTimestamp = nil
            lastXTimestamp = nil
            return .none
        }
    }
}
