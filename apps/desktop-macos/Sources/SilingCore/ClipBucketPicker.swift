import Foundation

public struct ClipBucketPartition: Equatable, Sendable {
    public let orderedIds: [String]
    public let inline: [ClipBasketSummary]
    public let overflow: [ClipBasketSummary]

    public init(orderedIds: [String], inline: [ClipBasketSummary], overflow: [ClipBasketSummary]) {
        self.orderedIds = orderedIds
        self.inline = inline
        self.overflow = overflow
    }
}

public enum ClipBucketPicker {
    public static let defaultMaxInlineCount = 5

    /// Orders clip baskets for interactive toast display and splits them into inline pills vs overflow menu.
    /// - When `pinnedOrder` is empty (initial toast appearance), active baskets come before archived baskets
    ///   while preserving server order within each group.
    /// - When `pinnedOrder` is non-empty (subsequent switches within the same open toast), existing pill
    ///   positions stay stable so buttons never jump under the cursor; newly created baskets appear first.
    /// - Always guarantees `currentBasketId` (when present) appears inside `inline`.
    public static func partition(
        baskets: [ClipBasketSummary],
        currentBasketId: String,
        pinnedOrder: [String] = [],
        maxInlineCount: Int = defaultMaxInlineCount
    ) -> ClipBucketPartition {
        let limit = max(1, maxInlineCount)

        // Deduplicate by id while preserving first occurrence
        var byId: [String: ClipBasketSummary] = [:]
        var uniqueBaskets: [ClipBasketSummary] = []
        uniqueBaskets.reserveCapacity(baskets.count)
        for b in baskets where byId[b.id] == nil {
            byId[b.id] = b
            uniqueBaskets.append(b)
        }

        var ordered: [ClipBasketSummary] = []
        ordered.reserveCapacity(uniqueBaskets.count)

        if pinnedOrder.isEmpty {
            let active = uniqueBaskets.filter { !$0.isArchived }
            let archived = uniqueBaskets.filter { $0.isArchived }
            ordered.append(contentsOf: active)
            ordered.append(contentsOf: archived)
        } else {
            let pinnedSet = Set(pinnedOrder)
            // Any brand-new basket created during this toast session is promoted to the front
            let newlyAdded = uniqueBaskets.filter { !pinnedSet.contains($0.id) }
            ordered.append(contentsOf: newlyAdded)
            for id in pinnedOrder {
                if let item = byId[id] {
                    ordered.append(item)
                }
            }
        }

        // Ensure currentBasketId is visible within inline slots
        if !currentBasketId.isEmpty,
           let curIdx = ordered.firstIndex(where: { $0.id == currentBasketId }),
           curIdx >= limit {
            let current = ordered.remove(at: curIdx)
            let insertAt = min(limit - 1, ordered.count)
            ordered.insert(current, at: insertAt)
        }

        let inline = Array(ordered.prefix(limit))
        let overflow = ordered.count > limit ? Array(ordered.dropFirst(limit)) : []
        return ClipBucketPartition(
            orderedIds: ordered.map(\.id),
            inline: inline,
            overflow: overflow
        )
    }

    public static func displayTitle(for rawTitle: String?) -> String {
        let trimmed = (rawTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "默认收集篮" : trimmed
    }

    public static func pillTitle(for basket: ClipBasketSummary, maxChars: Int = 12) -> String {
        let base = basket.displayTitle
        guard maxChars > 1, base.count > maxChars else { return base }
        return String(base.prefix(maxChars - 1)) + "…"
    }

    public static func resolveBasketTitle(
        basketId: String,
        explicitTitle: String?,
        baskets: [ClipBasketSummary]
    ) -> String {
        if let explicit = explicitTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
            return explicit
        }
        if let matched = baskets.first(where: { $0.id == basketId }) {
            return matched.displayTitle
        }
        return "默认收集篮"
    }
}
