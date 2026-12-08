import Darwin
import Foundation

public struct RecorderBridgeInfo: Codable, Equatable, Sendable {
    public let pid: Int32
    public let port: Int
    public let token: String
}

/// Minimal token-authenticated loopback HTTP server (127.0.0.1:ephemeral) so the DSH Web Host
/// can start/pause/stop/poll the native macOS dual-track recorder cleanly.
public final class RecorderBridgeServer: @unchecked Sendable {
    public struct Handlers {
        public let onStatus: () -> [String: Any]
        public let onStart: (_ meetingId: String, _ mode: String, _ outputDir: String) throws -> [String: Any]
        public let onPause: () throws -> [String: Any]
        public let onResume: () throws -> [String: Any]
        public let onStop: () throws -> [String: Any]
        public let onAssistantStatus: (() -> [String: Any])?
        public let onAssistantConfig: ((_ patch: [String: Any]) throws -> [String: Any])?
        public let onAssistantAction: ((_ action: String, _ payload: [String: Any]) throws -> [String: Any])?
        public let onMailNotify: ((_ payload: [String: Any]) -> [String: Any])?
        public let onAgentStatus: ((_ payload: [String: Any]) -> [String: Any])?

        public init(
            onStatus: @escaping () -> [String: Any],
            onStart: @escaping (_ meetingId: String, _ mode: String, _ outputDir: String) throws -> [String: Any],
            onPause: @escaping () throws -> [String: Any],
            onResume: @escaping () throws -> [String: Any],
            onStop: @escaping () throws -> [String: Any],
            onAssistantStatus: (() -> [String: Any])? = nil,
            onAssistantConfig: ((_ patch: [String: Any]) throws -> [String: Any])? = nil,
            onAssistantAction: ((_ action: String, _ payload: [String: Any]) throws -> [String: Any])? = nil,
            onMailNotify: ((_ payload: [String: Any]) -> [String: Any])? = nil,
            onAgentStatus: ((_ payload: [String: Any]) -> [String: Any])? = nil
        ) {
            self.onStatus = onStatus
            self.onStart = onStart
            self.onPause = onPause
            self.onResume = onResume
            self.onStop = onStop
            self.onAssistantStatus = onAssistantStatus
            self.onAssistantConfig = onAssistantConfig
            self.onAssistantAction = onAssistantAction
            self.onMailNotify = onMailNotify
            self.onAgentStatus = onAgentStatus
        }
    }

    private let bridgeFileURL: URL
    private let handlers: Handlers
    private let token: String
    private var listenFD: Int32 = -1
    private var running = false
    private let queue = DispatchQueue(label: "com.siling.app.recorder.bridge", qos: .utility, attributes: .concurrent)
    public private(set) var boundPort: Int = 0

    public init(bridgeFileURL: URL, handlers: Handlers) {
        self.bridgeFileURL = bridgeFileURL
        self.handlers = handlers
        var bytes = [UInt8](repeating: 0, count: 24)
        for i in 0..<bytes.count { bytes[i] = UInt8.random(in: 0...255) }
        self.token = bytes.map { String(format: "%02x", $0) }.joined()
    }

    public func start() throws {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }

        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0 // OS picks a free loopback port
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bindRes = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindRes == 0 else {
            close(fd)
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }

        var boundAddr = sockaddr_in()
        var addrLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &boundAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(fd, $0, &addrLen)
            }
        }
        let port = Int(UInt16(bigEndian: boundAddr.sin_port))
        guard listen(fd, 16) == 0 else {
            close(fd)
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }

        self.listenFD = fd
        self.boundPort = port
        self.running = true

        try writeBridgeFile(port: port)

        DispatchQueue.global(qos: .utility).async { [weak self] in
            self?.acceptLoop()
        }
    }

    public func stop() {
        running = false
        if listenFD >= 0 {
            close(listenFD)
            listenFD = -1
        }
        // Only remove the shared bridge file if it still belongs to this process and token
        // so a retiring instance never deletes a newly launched instance's bridge file.
        let myPid = ProcessInfo.processInfo.processIdentifier
        if let data = try? Data(contentsOf: bridgeFileURL),
           let info = try? JSONDecoder().decode(RecorderBridgeInfo.self, from: data) {
            if info.pid == myPid && info.token == token {
                try? FileManager.default.removeItem(at: bridgeFileURL)
            }
        }
    }

    private func writeBridgeFile(port: Int) throws {
        let dir = bridgeFileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let info = RecorderBridgeInfo(
            pid: ProcessInfo.processInfo.processIdentifier,
            port: port,
            token: token
        )
        let data = try JSONEncoder().encode(info)
        try data.write(to: bridgeFileURL, options: .atomic)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: bridgeFileURL.path)
    }

    private func acceptLoop() {
        while running && listenFD >= 0 {
            var clientAddr = sockaddr_in()
            var clientLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let clientFD = withUnsafeMutablePointer(to: &clientAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    accept(listenFD, $0, &clientLen)
                }
            }
            if clientFD < 0 {
                if !running { break }
                continue
            }
            queue.async { [weak self] in
                self?.handleClient(clientFD)
            }
        }
    }

    private func handleClient(_ fd: Int32) {
        defer { close(fd) }
        var tv = timeval(tv_sec: 4, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var raw = Data()
        var buf = [UInt8](repeating: 0, count: 4096)
        var headerEndIdx: Int?
        var expectedBodyLen = 0

        while raw.count < 256 * 1024 {
            let n = recv(fd, &buf, buf.count, 0)
            if n <= 0 { break }
            raw.append(contentsOf: buf[0..<n])
            if headerEndIdx == nil, let sepRange = raw.range(of: Data("\r\n\r\n".utf8)) {
                headerEndIdx = sepRange.upperBound
                let headerText = String(data: raw[..<sepRange.lowerBound], encoding: .utf8) ?? ""
                for line in headerText.split(separator: "\r\n") {
                    if line.lowercased().hasPrefix("content-length:") {
                        expectedBodyLen = Int(line.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) ?? 0
                    }
                }
            }
            if let endIdx = headerEndIdx, raw.count >= endIdx + expectedBodyLen {
                break
            }
        }

        guard let endIdx = headerEndIdx else {
            sendJSON(fd, status: 400, payload: ["error": "无效 HTTP 请求"])
            return
        }

        let headerText = String(data: raw[..<(endIdx - 4)], encoding: .utf8) ?? ""
        let lines = headerText.split(separator: "\r\n")
        guard let reqLine = lines.first else {
            sendJSON(fd, status: 400, payload: ["error": "空请求"])
            return
        }
        let parts = reqLine.split(separator: " ")
        let method = parts.count >= 1 ? String(parts[0]) : "GET"
        let path = parts.count >= 2 ? String(parts[1]) : "/"

        var suppliedToken = ""
        for line in lines.dropFirst() {
            if let colon = line.firstIndex(of: ":") {
                let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                if key == "x-recorder-token" {
                    suppliedToken = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                }
            }
        }
        guard suppliedToken == token else {
            sendJSON(fd, status: 401, payload: ["error": "Unauthorized"])
            return
        }

        let bodyData = raw[endIdx..<min(raw.count, endIdx + expectedBodyLen)]
        let jsonBody = (try? JSONSerialization.jsonObject(with: bodyData)) as? [String: Any] ?? [:]

        do {
            switch (method, path) {
            case ("GET", "/status"):
                sendJSON(fd, status: 200, payload: handlers.onStatus())
            case ("POST", "/start"):
                let mid = jsonBody["meetingId"] as? String ?? ""
                let mode = jsonBody["mode"] as? String ?? "dual"
                let outDir = jsonBody["outputDir"] as? String ?? ""
                guard !mid.isEmpty, !outDir.isEmpty else {
                    sendJSON(fd, status: 400, payload: ["error": "缺少 meetingId 或 outputDir"])
                    return
                }
                sendJSON(fd, status: 200, payload: try handlers.onStart(mid, mode, outDir))
            case ("POST", "/pause"):
                sendJSON(fd, status: 200, payload: try handlers.onPause())
            case ("POST", "/resume"):
                sendJSON(fd, status: 200, payload: try handlers.onResume())
            case ("POST", "/stop"):
                sendJSON(fd, status: 200, payload: try handlers.onStop())
            case ("GET", "/assistant/status"):
                guard let fn = handlers.onAssistantStatus else {
                    sendJSON(fd, status: 404, payload: ["error": "Assistant status not supported"])
                    return
                }
                sendJSON(fd, status: 200, payload: fn())
            case ("POST", "/assistant/config"):
                guard let fn = handlers.onAssistantConfig else {
                    sendJSON(fd, status: 404, payload: ["error": "Assistant config not supported"])
                    return
                }
                sendJSON(fd, status: 200, payload: try fn(jsonBody))
            case ("POST", "/assistant/action"):
                guard let fn = handlers.onAssistantAction else {
                    sendJSON(fd, status: 404, payload: ["error": "Assistant action not supported"])
                    return
                }
                let action = jsonBody["action"] as? String ?? ""
                guard !action.isEmpty else {
                    sendJSON(fd, status: 400, payload: ["error": "缺少 action 参数"])
                    return
                }
                sendJSON(fd, status: 200, payload: try fn(action, jsonBody))
            case ("POST", "/mail/notify"):
                guard let fn = handlers.onMailNotify else {
                    sendJSON(fd, status: 404, payload: ["error": "Mail notify not supported"])
                    return
                }
                sendJSON(fd, status: 200, payload: fn(jsonBody))
            case ("POST", "/agent/status"):
                guard let fn = handlers.onAgentStatus else {
                    sendJSON(fd, status: 404, payload: ["error": "Agent status not supported"])
                    return
                }
                sendJSON(fd, status: 200, payload: fn(jsonBody))
            default:
                sendJSON(fd, status: 404, payload: ["error": "Not found"])
            }
        } catch {
            sendJSON(fd, status: 400, payload: ["error": error.localizedDescription])
        }
    }

    private func sendJSON(_ fd: Int32, status: Int, payload: [String: Any]) {
        let body = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
        let statusText = status == 200 ? "OK" : status == 401 ? "Unauthorized" : status == 404 ? "Not Found" : "Bad Request"
        let header = "HTTP/1.1 \(status) \(statusText)\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
        var response = Data(header.utf8)
        response.append(body)
        response.withUnsafeBytes { raw in
            if let ptr = raw.baseAddress {
                var sent = 0
                while sent < raw.count {
                    let n = send(fd, ptr.advanced(by: sent), raw.count - sent, 0)
                    if n <= 0 { break }
                    sent += n
                }
            }
        }
    }
}
