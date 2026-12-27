import Darwin
import Foundation

public struct ClipBasketSummary: Codable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let status: String
    public let count: Int
    public let target: String
    public let group: String
    public let updatedAt: String
    public let hasProposal: Bool
    public let savedCount: Int

    public init(
        id: String,
        title: String,
        status: String = "active",
        count: Int = 0,
        target: String = "notes",
        group: String = "专题笔记",
        updatedAt: String = "",
        hasProposal: Bool = false,
        savedCount: Int = 0
    ) {
        self.id = id
        self.title = title
        self.status = status
        self.count = count
        self.target = target
        self.group = group
        self.updatedAt = updatedAt
        self.hasProposal = hasProposal
        self.savedCount = savedCount
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, status, count, target, group, updatedAt, hasProposal, savedCount
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        self.status = try c.decodeIfPresent(String.self, forKey: .status) ?? "active"
        self.count = try c.decodeIfPresent(Int.self, forKey: .count) ?? 0
        self.target = try c.decodeIfPresent(String.self, forKey: .target) ?? "notes"
        self.group = try c.decodeIfPresent(String.self, forKey: .group) ?? "专题笔记"
        self.updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
        self.hasProposal = try c.decodeIfPresent(Bool.self, forKey: .hasProposal) ?? false
        self.savedCount = try c.decodeIfPresent(Int.self, forKey: .savedCount) ?? 0
    }

    public var isArchived: Bool {
        status == "archived"
    }

    public var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "空收集篮" : trimmed
    }
}

public struct ClipAddedItemRef: Codable, Equatable, Sendable {
    public let id: String

    public init(id: String) {
        self.id = id
    }
}

public struct ClipAutoBucketResult: Codable, Equatable, Sendable {
    public let fromBasketId: String?
    public let toBasketId: String?
    public let toBasketTitle: String?
    public let basketCount: Int?
    public let method: String?
    public let confidence: Double?
    public let reason: String?
    public let undoId: String?
    public let pending: Bool?

    public init(
        fromBasketId: String? = nil,
        toBasketId: String? = nil,
        toBasketTitle: String? = nil,
        basketCount: Int? = nil,
        method: String? = nil,
        confidence: Double? = nil,
        reason: String? = nil,
        undoId: String? = nil,
        pending: Bool? = nil
    ) {
        self.fromBasketId = fromBasketId
        self.toBasketId = toBasketId
        self.toBasketTitle = toBasketTitle
        self.basketCount = basketCount
        self.method = method
        self.confidence = confidence
        self.reason = reason
        self.undoId = undoId
        self.pending = pending
    }
}

public struct ClipAutoBucketStatusEntry: Codable, Equatable, Sendable {
    public let itemId: String
    public let state: String
    public let fromBasketId: String?
    public let toBasketId: String?
    public let toBasketTitle: String?
    public let basketCount: Int?
    public let method: String?
    public let confidence: Double?
    public let reason: String?
    public let source: String?
    public let model: String?
    public let error: String?
    public let undoId: String?
    public let updatedAt: String?
}

public struct ClipAutoBucketStatusResponse: Codable, Equatable, Sendable {
    public let status: ClipAutoBucketStatusEntry?
    public let activeBasketId: String?
    public let baskets: [ClipBasketSummary]?
    public let revision: Int?
    public let llmError: String?
}

public struct ClipAddResponse: Codable, Equatable, Sendable {
    public let item: ClipAddedItemRef?
    public let basketId: String
    public let basketTitle: String?
    public let activeBasketId: String?
    public let baskets: [ClipBasketSummary]?
    public let count: Int
    public let label: String
    public let features: [String]
    public let strategy: String
    public let revision: Int
    public let autoBucketEnabled: Bool?
    public let autoBucketPending: Bool?
    public let autoBucketed: ClipAutoBucketResult?
}

public struct ClipAddedFileSummary: Codable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let fileName: String
    public let lineRange: String?
    public let kind: String
    public let features: [String]
}

public struct ClipAddFilesResponse: Codable, Equatable, Sendable {
    public let basketId: String
    public let activeBasketId: String?
    public let baskets: [ClipBasketSummary]?
    public let count: Int
    public let addedCount: Int
    public let skippedCount: Int
    public let label: String
    public let items: [ClipAddedFileSummary]
    public let warnings: [String]
    public let revision: Int
    public let autoBucketEnabled: Bool?
    public let autoBucketPending: Bool?
}

public struct ClipBasketsSnapshot: Codable, Equatable, Sendable {
    public let revision: Int
    public let activeBasketId: String
    public let baskets: [ClipBasketSummary]
}

public struct ClipMovedTarget: Codable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let count: Int
    public let createdNew: Bool
}

public struct ClipMoveItemResponse: Codable, Equatable, Sendable {
    public let revision: Int
    public let activeBasketId: String
    public let baskets: [ClipBasketSummary]
    public let movedTo: ClipMovedTarget
    public let unchanged: Bool?
    public let movedCount: Int?
}

public struct NativeMeetingStartResponse: Codable, Equatable, Sendable {
    public let meetingId: String
    public let title: String
    public let outputDir: String
}

public struct NativeMeetingStopResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let meetingId: String
    public let durationMs: Int
    public let audioLocation: String
}

public struct ClipRemoteConfig: Codable, Equatable, Sendable {
    public let enabled: Bool
    public let defaultTarget: String
    public let defaultGroup: String
    public let agentEnabled: Bool
    public let autoClearAfterSave: Bool
    public let preserveSourceMeta: Bool
}

public struct MailBadgeMessage: Codable, Equatable, Sendable {
    public let messageId: String
    public let threadId: String
    public let accountId: String
    public let accountName: String
    public let accountEmail: String
    public let accountColor: String
    public let subject: String
    public let fromName: String
    public let fromAddress: String
    public let snippet: String
    public let sentAt: Int64

    public init(
        messageId: String = "",
        threadId: String = "",
        accountId: String = "",
        accountName: String = "",
        accountEmail: String = "",
        accountColor: String = "#2563eb",
        subject: String = "",
        fromName: String = "",
        fromAddress: String = "",
        snippet: String = "",
        sentAt: Int64 = 0
    ) {
        self.messageId = messageId
        self.threadId = threadId
        self.accountId = accountId
        self.accountName = accountName
        self.accountEmail = accountEmail
        self.accountColor = accountColor
        self.subject = subject
        self.fromName = fromName
        self.fromAddress = fromAddress
        self.snippet = snippet
        self.sentAt = sentAt
    }

    public var displaySender: String {
        let name = fromName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty { return name }
        return fromAddress.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

public struct MailBadgeSummary: Codable, Equatable, Sendable {
    public let inboxUnread: Int
    public let unreadTotal: Int
    public let latestUnread: MailBadgeMessage?
    public let focusSeq: Int
    public let focusThreadId: String
}

public struct MailMarkReadResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let updated: Int
    public let remotePending: Bool
    public let badge: MailBadgeSummary
}

public enum DshClientError: LocalizedError {
    case workspaceOffline
    case authFailed(String)
    case apiError(String)
    case disabled(String)

    public var errorDescription: String? {
        switch self {
        case .workspaceOffline:
            return "Siling 工作台未运行"
        case .authFailed(let msg):
            return "工作台认证失败：\(msg)"
        case .apiError(let msg):
            return msg
        case .disabled(let msg):
            return msg
        }
    }
}

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

public final class DshClient: @unchecked Sendable {
    public private(set) var config: ClipperConfig
    private var cachedCookies: [HTTPCookie] = []
    private let lock = NSLock()
    private var launching = false
    private let session: URLSession
    private let fileSession: URLSession
    private let noRedirectSession: URLSession
    private let noRedirectDelegate = NoRedirectDelegate()

    public init(config: ClipperConfig) {
        self.config = config
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 6
        cfg.timeoutIntervalForResource = 12
        cfg.httpShouldSetCookies = false
        self.session = URLSession(configuration: cfg)

        let fileCfg = URLSessionConfiguration.ephemeral
        fileCfg.timeoutIntervalForRequest = 30
        fileCfg.timeoutIntervalForResource = 60
        fileCfg.httpShouldSetCookies = false
        self.fileSession = URLSession(configuration: fileCfg)

        self.noRedirectSession = URLSession(configuration: cfg, delegate: noRedirectDelegate, delegateQueue: nil)
    }

    public func updateConfig(_ next: ClipperConfig) {
        lock.lock()
        let portChanged = next.port != config.port || next.workspaceCheckout != config.workspaceCheckout
        self.config = next
        if portChanged {
            self.cachedCookies = []
        }
        lock.unlock()
    }

    public func currentCookies() -> [HTTPCookie] {
        lock.lock()
        defer { lock.unlock() }
        return cachedCookies
    }

    public func clearCookies() {
        lock.lock()
        cachedCookies = []
        lock.unlock()
    }

    private func cookieHeader(for cookies: [HTTPCookie]) -> String {
        cookies.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
    }

    /// Exchanges DSH's loopback `/?token=...` login URL for its `HttpOnly` owner cookie.
    public func exchangeToken(loginURL: URL) async throws -> [HTTPCookie] {
        var req = URLRequest(url: loginURL)
        req.httpMethod = "GET"
        let (_, response) = try await noRedirectSession.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw DshClientError.authFailed("无效响应")
        }
        guard (200...399).contains(http.statusCode) else {
            throw DshClientError.authFailed("HTTP \(http.statusCode)")
        }
        var headerFields: [String: String] = [:]
        for (k, v) in http.allHeaderFields {
            if let ks = k as? String, let vs = v as? String {
                headerFields[ks] = vs
            }
        }
        let cookies = HTTPCookie.cookies(withResponseHeaderFields: headerFields, for: loginURL)
        if cookies.isEmpty {
            throw DshClientError.authFailed("未返回认证 Cookie")
        }
        lock.withLock {
            self.cachedCookies = cookies
        }
        return cookies
    }

    public func ensureAuthenticated(forceRefresh: Bool = false) async throws -> [HTTPCookie] {
        if !forceRefresh {
            let existing = currentCookies()
            if !existing.isEmpty {
                return existing
            }
        }
        guard let loginURL = config.discoverLoginURL() else {
            throw DshClientError.workspaceOffline
        }
        do {
            return try await exchangeToken(loginURL: loginURL)
        } catch {
            throw DshClientError.workspaceOffline
        }
    }

    public func isServerReachable() async -> Bool {
        do {
            _ = try await ensureAuthenticated()
            let _: [String: Any] = try await postClipRaw(body: ["session": "native-clipper", "op": "view", "revision": -1])
            return true
        } catch {
            return false
        }
    }

    private func postJsonRaw(
        path: String,
        body: [String: Any],
        retryAuth: Bool = true,
        useExtendedTimeout: Bool = false
    ) async throws -> [String: Any] {
        let cookies = try await ensureAuthenticated()
        let url = config.baseOriginURL.appendingPathComponent(path)
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(cookieHeader(for: cookies), forHTTPHeaderField: "Cookie")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        let data: Data
        let response: URLResponse
        do {
            let activeSession = useExtendedTimeout ? fileSession : session
            (data, response) = try await activeSession.data(for: req)
        } catch {
            throw DshClientError.workspaceOffline
        }
        guard let http = response as? HTTPURLResponse else {
            throw DshClientError.workspaceOffline
        }
        if http.statusCode == 401 && retryAuth {
            clearCookies()
            _ = try await ensureAuthenticated(forceRefresh: true)
            return try await postJsonRaw(
                path: path,
                body: body,
                retryAuth: false,
                useExtendedTimeout: useExtendedTimeout
            )
        }
        let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        if http.statusCode >= 400 {
            let msg = parsed["error"] as? String ?? "请求失败（HTTP \(http.statusCode)）"
            if msg.contains("已关闭") {
                throw DshClientError.disabled(msg)
            }
            throw DshClientError.apiError(msg)
        }
        return parsed
    }

    private func postClipRaw(
        body: [String: Any],
        retryAuth: Bool = true,
        useExtendedTimeout: Bool = false
    ) async throws -> [String: Any] {
        try await postJsonRaw(
            path: "api/siling.clip",
            body: body,
            retryAuth: retryAuth,
            useExtendedTimeout: useExtendedTimeout
        )
    }

    private func postMeetingRaw(body: [String: Any], retryAuth: Bool = true) async throws -> [String: Any] {
        try await postJsonRaw(path: "api/siling.meeting", body: body, retryAuth: retryAuth)
    }

    private func postMailRaw(body: [String: Any], retryAuth: Bool = true) async throws -> [String: Any] {
        try await postJsonRaw(path: "api/mail.rpc", body: body, retryAuth: retryAuth)
    }

    private func postUawRaw(body: [String: Any], retryAuth: Bool = true) async throws -> [String: Any] {
        try await postJsonRaw(path: "api/uaw.rpc", body: body, retryAuth: retryAuth)
    }

    public func addClip(_ payload: CapturedClipPayload, basketId: String? = nil) async throws -> ClipAddResponse {
        var body: [String: Any] = [
            "session": "native-clipper",
            "op": "add",
            "html": payload.html,
            "text": payload.text,
            "appName": payload.appName,
            "bundleId": payload.bundleId,
            "windowTitle": payload.windowTitle,
            "url": payload.url,
        ]
        if let bid = basketId?.trimmingCharacters(in: .whitespacesAndNewlines), !bid.isEmpty {
            body["basketId"] = bid
            body["fallbackToActive"] = true
        }
        let parsed = try await postClipRaw(body: body)
        let encoded = try JSONSerialization.data(withJSONObject: parsed)
        return try JSONDecoder().decode(ClipAddResponse.self, from: encoded)
    }

    public func addFiles(
        _ refs: [DroppedFileRef],
        appName: String = "悬浮窗拖入",
        bundleId: String = "",
        windowTitle: String = "",
        basketId: String? = nil
    ) async throws -> ClipAddFilesResponse {
        let serialized: [[String: Any]] = refs.map { ref in
            var dict: [String: Any] = [
                "path": ref.path,
                "rawRef": ref.rawRef,
            ]
            if let start = ref.lineStart { dict["lineStart"] = start }
            if let end = ref.lineEnd { dict["lineEnd"] = end }
            return dict
        }
        var body: [String: Any] = [
            "session": "native-clipper",
            "op": "addFiles",
            "files": serialized,
            "appName": appName,
            "bundleId": bundleId,
            "windowTitle": windowTitle,
        ]
        if let bid = basketId?.trimmingCharacters(in: .whitespacesAndNewlines), !bid.isEmpty {
            body["basketId"] = bid
            body["fallbackToActive"] = true
        }
        let parsed = try await postClipRaw(body: body, useExtendedTimeout: true)
        let encoded = try JSONSerialization.data(withJSONObject: parsed)
        return try JSONDecoder().decode(ClipAddFilesResponse.self, from: encoded)
    }

    public func fetchClipBaskets() async throws -> ClipBasketsSnapshot {
        let parsed = try await postClipRaw(body: [
            "session": "native-clipper",
            "op": "view",
        ])
        let encoded = try JSONSerialization.data(withJSONObject: parsed)
        return try JSONDecoder().decode(ClipBasketsSnapshot.self, from: encoded)
    }

    public func selectClipBasket(_ basketId: String) async throws -> ClipBasketsSnapshot {
        let parsed = try await postClipRaw(body: [
            "session": "native-clipper",
            "op": "selectBasket",
            "basketId": basketId,
        ])
        let encoded = try JSONSerialization.data(withJSONObject: parsed)
        return try JSONDecoder().decode(ClipBasketsSnapshot.self, from: encoded)
    }

    public func fetchAutoBucketStatus(itemId: String) async throws -> ClipAutoBucketStatusResponse {
        let parsed = try await postClipRaw(body: [
            "session": "native-clipper",
            "op": "autoBucketStatus",
            "itemId": itemId,
        ])
        let encoded = try JSONSerialization.data(withJSONObject: parsed)
        return try JSONDecoder().decode(ClipAutoBucketStatusResponse.self, from: encoded)
    }

    public func undoClipMove(undoId: String) async throws -> ClipBasketsSnapshot {
        let parsed = try await postClipRaw(body: [
            "session": "native-clipper",
            "op": "undoMove",
            "undoId": undoId,
        ])
        let encoded = try JSONSerialization.data(withJSONObject: parsed)
        return try JSONDecoder().decode(ClipBasketsSnapshot.self, from: encoded)
    }

    public func classifyAndApplyClipItem(basketId: String, itemId: String) async throws -> ClipAutoBucketStatusResponse {
        let parsed = try await postClipRaw(
            body: [
                "session": "native-clipper",
                "op": "classifyItem",
                "basketId": basketId,
                "itemId": itemId,
                "apply": true,
            ],
            useExtendedTimeout: true
        )
        let encoded = try JSONSerialization.data(withJSONObject: parsed)
        return try JSONDecoder().decode(ClipAutoBucketStatusResponse.self, from: encoded)
    }

    public func moveClipItems(
        fromBasketId: String,
        toBasketId: String? = nil,
        itemIds: [String],
        createNew: Bool = false,
        newTitle: String = "",
        activateTarget: Bool = true
    ) async throws -> ClipMoveItemResponse {
        let cleanIds = itemIds
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard let firstId = cleanIds.first else {
            throw DshClientError.apiError("找不到要移动的片段")
        }

        var body: [String: Any] = [
            "session": "native-clipper",
            "op": "moveItem",
            "fromBasketId": fromBasketId,
            "itemId": firstId,
            "createNew": createNew,
            "activateTarget": activateTarget,
        ]
        if cleanIds.count > 1 {
            body["itemIds"] = cleanIds
        }
        if let target = toBasketId?.trimmingCharacters(in: .whitespacesAndNewlines), !target.isEmpty, !createNew {
            body["toBasketId"] = target
        }
        let cleanTitle = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if createNew && !cleanTitle.isEmpty {
            body["newTitle"] = cleanTitle
        }

        let parsed = try await postClipRaw(body: body)
        let encoded = try JSONSerialization.data(withJSONObject: parsed)
        var result = try JSONDecoder().decode(ClipMoveItemResponse.self, from: encoded)

        // Backwards-compatibility fallback when connected to an older DSH process that only moves single itemId
        if result.movedCount == nil && cleanIds.count > 1 {
            let destId = result.movedTo.id
            for extraId in cleanIds.dropFirst() {
                let extraParsed = try await postClipRaw(body: [
                    "session": "native-clipper",
                    "op": "moveItem",
                    "fromBasketId": fromBasketId,
                    "toBasketId": destId,
                    "itemId": extraId,
                    "createNew": false,
                    "activateTarget": activateTarget,
                ])
                let extraData = try JSONSerialization.data(withJSONObject: extraParsed)
                result = try JSONDecoder().decode(ClipMoveItemResponse.self, from: extraData)
            }
        }

        // Backwards-compatibility fallback when connected to an older DSH process without `activateTarget`
        if activateTarget && result.activeBasketId != result.movedTo.id {
            if let selected = try? await selectClipBasket(result.movedTo.id) {
                result = ClipMoveItemResponse(
                    revision: selected.revision,
                    activeBasketId: selected.activeBasketId,
                    baskets: selected.baskets,
                    movedTo: result.movedTo,
                    unchanged: result.unchanged,
                    movedCount: result.movedCount ?? cleanIds.count
                )
            }
        }

        return result
    }

    public func setRemoteEnabled(_ enabled: Bool) async throws {
        _ = try await postClipRaw(body: [
            "session": "native-clipper",
            "op": "config",
            "enabled": enabled,
        ])
    }

    /// Signals any open Web Library Workspace tab to jump immediately to the Quick Clip section.
    public func notifyFocusClipTab() async {
        _ = try? await postClipRaw(body: [
            "session": "native-clipper",
            "op": "focus",
        ])
    }

    /// Signals any open Web Library Workspace tab to jump immediately to the Meeting Voice section.
    public func notifyFocusMeetingTab() async {
        _ = try? await postMeetingRaw(body: [
            "session": "native-clipper",
            "op": "focus",
        ])
    }

    /// Lightweight unread count + latest unread inbox metadata for syncing the desktop dock badge.
    public func fetchMailBadge() async throws -> MailBadgeSummary {
        let parsed = try await postMailRaw(body: ["op": "badge"])
        let encoded = try JSONSerialization.data(withJSONObject: parsed)
        return try JSONDecoder().decode(MailBadgeSummary.self, from: encoded)
    }

    /// Marks all unread messages in a thread (or fallback messageId) as read locally + queues
    /// background IMAP \Seen writeback, returning the updated badge and next unread message.
    public func markMailThreadRead(
        threadId: String,
        messageId: String = "",
        waitForRemote: Bool = false
    ) async throws -> MailMarkReadResponse {
        var payload: [String: Any] = [
            "op": "thread.markRead",
            "waitForRemote": waitForRemote,
        ]
        let cleanThread = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanMsg = messageId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanThread.isEmpty {
            payload["threadId"] = cleanThread
        }
        if !cleanMsg.isEmpty {
            payload["messageId"] = cleanMsg
        }
        let parsed = try await postMailRaw(body: payload)
        let encoded = try JSONSerialization.data(withJSONObject: parsed)
        return try JSONDecoder().decode(MailMarkReadResponse.self, from: encoded)
    }

    /// Signals any open Web Workspace tab to switch immediately to the Mail workspace (and optionally open a thread).
    public func notifyFocusMailTab(threadId: String = "") async {
        var payload: [String: Any] = ["op": "focus"]
        let trimmed = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            payload["threadId"] = trimmed
        }
        _ = try? await postMailRaw(body: payload)
    }

    /// Signals any open Web Workspace tab to switch immediately to Agent 工作台 (and optionally open a session).
    public func notifyFocusAgentsTab(sessionKey: String = "") async {
        var payload: [String: Any] = ["op": "ui.focus"]
        let trimmed = sessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            payload["sessionKey"] = trimmed
        }
        _ = try? await postUawRaw(body: payload)
    }

    /// Lightweight aggregated AgentHub activity summary for driving the desktop companion pet's animations.
    public func fetchAgentActivitySummary() async throws -> PetAgentActivity {
        let parsed = try await postUawRaw(body: ["op": "pet.status"])
        return PetAgentActivity.fromDictionary(parsed)
    }

    public func startNativeMeeting(mode: String) async throws -> NativeMeetingStartResponse {
        let parsed = try await postMeetingRaw(body: [
            "session": "native-clipper",
            "op": "nativeStart",
            "mode": mode,
        ])
        let encoded = try JSONSerialization.data(withJSONObject: parsed)
        return try JSONDecoder().decode(NativeMeetingStartResponse.self, from: encoded)
    }

    public func stopNativeMeeting(
        meetingId: String,
        micPath: String,
        systemPath: String,
        durationMs: Int
    ) async throws -> NativeMeetingStopResponse {
        let parsed = try await postMeetingRaw(body: [
            "session": "native-clipper",
            "op": "nativeStop",
            "meetingId": meetingId,
            "micPath": micPath,
            "systemPath": systemPath,
            "durationMs": durationMs,
        ])
        let encoded = try JSONSerialization.data(withJSONObject: parsed)
        return try JSONDecoder().decode(NativeMeetingStopResponse.self, from: encoded)
    }

    public func addNativeMeetingMarker(meetingId: String, text: String, timeMs: Int) async throws {
        _ = try await postMeetingRaw(body: [
            "session": "native-clipper",
            "op": "nativeMarker",
            "meetingId": meetingId,
            "text": text,
            "timeMs": timeMs,
        ])
    }

    /// Fast loopback TCP liveness check for 127.0.0.1:<port> (used by the DSH lifecycle watchdog).
    public func isPortListening() -> Bool {
        let portNum = UInt16(clamping: config.port)
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }

        var tv = timeval(tv_sec: 0, tv_usec: 250_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = portNum.bigEndian
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let res = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return res == 0
    }

    public static func isProcessAlive(_ pid: pid_t) -> Bool {
        guard pid > 0 else { return false }
        if kill(pid, 0) == 0 { return true }
        return errno == EPERM
    }

    // MARK: - Offline Queue (never lose a clip if DSH is starting up)

    public func enqueueOffline(_ payload: CapturedClipPayload) throws {
        let url = config.offlineQueueURL
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(payload)
        var line = data
        line.append(0x0A)
        if FileManager.default.fileExists(atPath: url.path) {
            let handle = try FileHandle(forWritingTo: url)
            defer { try? handle.close() }
            try handle.seekToEnd()
            try handle.write(contentsOf: line)
        } else {
            try line.write(to: url, options: .atomic)
        }
    }

    public func readOfflineQueue() -> [CapturedClipPayload] {
        let url = config.offlineQueueURL
        guard let raw = try? String(contentsOf: url, encoding: .utf8) else { return [] }
        let decoder = JSONDecoder()
        return raw
            .split(separator: "\n")
            .compactMap { line in
                guard let data = String(line).data(using: .utf8) else { return nil }
                return try? decoder.decode(CapturedClipPayload.self, from: data)
            }
    }

    @discardableResult
    public func flushOfflineQueue() async -> Int {
        let queued = readOfflineQueue()
        guard !queued.isEmpty else { return 0 }
        var sent = 0
        var remaining: [CapturedClipPayload] = []
        for (idx, item) in queued.enumerated() {
            do {
                if let refs = item.fileRefs, !refs.isEmpty {
                    _ = try await addFiles(
                        refs,
                        appName: item.appName.isEmpty ? "悬浮窗拖入" : item.appName,
                        bundleId: item.bundleId,
                        windowTitle: item.windowTitle
                    )
                } else {
                    _ = try await addClip(item)
                }
                sent += 1
            } catch {
                remaining = Array(queued[idx...])
                break
            }
        }
        let url = config.offlineQueueURL
        if remaining.isEmpty {
            try? FileManager.default.removeItem(at: url)
        } else {
            let encoder = JSONEncoder()
            let lines = remaining.compactMap { try? String(data: encoder.encode($0), encoding: .utf8) }.joined(separator: "\n") + "\n"
            try? lines.write(to: url, atomically: true, encoding: .utf8)
        }
        return sent
    }

    /// Launches `apps/workspace/launch.py --no-open --no-clipper` via `LocalStackManager`
    /// (with hydrated login shell PATH and resolved Conda/Homebrew Python) if DSH is not running.
    public func ensureWorkspaceRunning(
        forceAutoStart: Bool = false,
        onProgress: ((String) -> Void)? = nil
    ) async throws -> [HTTPCookie] {
        if let cookies = try? await ensureAuthenticated(forceRefresh: true) {
            return cookies
        }
        guard forceAutoStart || config.autoStartWorkspace else {
            throw DshClientError.workspaceOffline
        }
        let script = config.launchScriptURL
        guard FileManager.default.fileExists(atPath: script.path) else {
            throw DshClientError.apiError("找不到启动脚本：\(script.path)")
        }

        let shouldStart: Bool = lock.withLock {
            if !launching {
                launching = true
                return true
            }
            return false
        }

        var launchErrorMessage: String?
        let errorLock = NSLock()

        if shouldStart {
            let cfg = config
            onProgress?("正在初始化本地 Python 与 Node 运行环境…")
            DispatchQueue.global(qos: .userInitiated).async {
                let result = LocalStackManager.runBackendLauncher(config: cfg, restartDsh: false) { line in
                    onProgress?(line)
                }
                if result.exitCode != 0 {
                    let tail = result.output
                        .split(whereSeparator: { $0.isNewline })
                        .suffix(4)
                        .joined(separator: " ")
                    errorLock.withLock {
                        launchErrorMessage = tail.isEmpty
                            ? "后台启动退出码 \(result.exitCode)"
                            : tail
                    }
                }
                self.lock.withLock {
                    self.launching = false
                }
            }
        } else {
            onProgress?("后台服务正在启动中，等待就绪…")
        }

        // Poll up to 90s (first cold frontend build + DSH boot can take 10-25s)
        for _ in 0..<180 {
            try await Task.sleep(nanoseconds: 500_000_000)
            if let cookies = try? await ensureAuthenticated(forceRefresh: true) {
                return cookies
            }
            let failedMsg = errorLock.withLock { launchErrorMessage }
            let stillLaunching = lock.withLock { self.launching }
            if !stillLaunching, let msg = failedMsg {
                throw DshClientError.apiError("后台启动失败：\(msg)")
            }
        }
        throw DshClientError.workspaceOffline
    }
}
