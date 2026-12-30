import Foundation
import Observation
import UIKit

enum ConnectionTransport: Equatable {
    case disconnected
    case connecting
    case lan
    case tunnel
    case failed(String)

    var label: String {
        switch self {
        case .disconnected: return "未连接"
        case .connecting: return "连接中..."
        case .lan: return "局域网直连"
        case .tunnel: return "远程隧道"
        case .failed: return "连接断开"
        }
    }

    var isConnected: Bool {
        self == .lan || self == .tunnel
    }
}

@MainActor
@Observable
final class ReinStore {
    var hostConfig: HostConnectionConfig?
    var transport: ConnectionTransport = .disconnected
    var activeBaseUrl: String?
    var agents: [AgentInfo] = []
    var workspaces: [Workspace] = []
    var sessions: [SessionSummary] = []
    var approvals: [ApprovalRequest] = []
    var eventsBySession: [String: [SessionEvent]] = [:]
    var timelineBySession: [String: [TimelineItem]] = [:]
    var lastError: String?

    var deepLinkSessionId: String?
    var pendingPairingURI: ParsedPairingURI?

    let bonjour = BonjourDiscovery()

    private var token: String?
    private var wsTask: URLSessionWebSocketTask?
    private var wsReceiveTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?
    private var activeSessionId: String?
    private var isStopped = false

    private let urlSession: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 15
        cfg.waitsForConnectivity = false
        return URLSession(configuration: cfg)
    }()

    var isPaired: Bool {
        hostConfig != nil && token != nil
    }

    var pendingApprovals: [ApprovalRequest] {
        approvals.filter { $0.status == .pending }
    }

    init() {
        self.hostConfig = KeychainStore.loadHostConfig()
        self.token = KeychainStore.loadToken()
        LocalNotifier.requestAuthorization()
    }

    // MARK: - Lifecycle

    func start() {
        isStopped = false
        bonjour.start()
        if isPaired {
            Task { await connect() }
        }
    }

    func handleSceneActive() {
        guard isPaired else { return }
        if !transport.isConnected {
            Task { await connect() }
        } else {
            Task { await refreshHostAndState() }
        }
    }

    func handleDeepLink(_ url: URL) {
        if let parsed = ParsedPairingURI.parse(url.absoluteString) {
            pendingPairingURI = parsed
            return
        }
        if url.scheme == "rein", url.host == "session" {
            let sid = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if !sid.isEmpty {
                deepLinkSessionId = sid
            }
        }
    }

    // MARK: - Pairing

    func pair(
        lanUrl: String?,
        remoteUrl: String?,
        code: String
    ) async throws {
        let cleanLan = normalizeBaseUrl(lanUrl)
        let cleanRemote = normalizeBaseUrl(remoteUrl)

        let candidates = [cleanLan, cleanRemote].compactMap { $0 }
        guard !candidates.isEmpty else {
            throw NSError(domain: "Rein", code: 400, userInfo: [NSLocalizedDescriptionKey: "请至少填写局域网地址或 Cloudflare Tunnel 地址"])
        }

        let deviceName = UIDevice.current.name
        let payload = PairExchangeRequest(code: code.trimmingCharacters(in: .whitespacesAndNewlines), deviceName: deviceName, platform: "ios")
        let body = try JSONEncoder().encode(payload)

        var lastErr: Error?
        for base in candidates {
            do {
                guard let url = URL(string: "\(base)/api/v1/pair/exchange") else { continue }
                var req = URLRequest(url: url)
                req.httpMethod = "POST"
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
                req.httpBody = body
                req.timeoutInterval = 6

                let (data, resp) = try await urlSession.data(for: req)
                guard let http = resp as? HTTPURLResponse else { continue }
                if http.statusCode != 200 {
                    let apiErr = (try? JSONDecoder().decode(ApiErrorResponse.self, from: data))?.error
                    throw NSError(domain: "Rein", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: apiErr ?? "配对失败 (HTTP \(http.statusCode))"])
                }

                let exchanged = try JSONDecoder().decode(PairExchangeResponse.self, from: data)
                let newConfig = HostConnectionConfig(
                    hostId: exchanged.hostId,
                    hostName: exchanged.hostName,
                    deviceId: exchanged.deviceId,
                    lanUrl: cleanLan,
                    remoteUrl: normalizeBaseUrl(exchanged.remoteUrl) ?? cleanRemote
                )
                KeychainStore.saveToken(exchanged.token)
                KeychainStore.saveHostConfig(newConfig)
                self.token = exchanged.token
                self.hostConfig = newConfig
                self.pendingPairingURI = nil
                self.lastError = nil

                await connect()
                return
            } catch {
                lastErr = error
            }
        }

        throw lastErr ?? NSError(domain: "Rein", code: 500, userInfo: [NSLocalizedDescriptionKey: "无法连接到 Rein Host"])
    }

    func updateEndpoints(lanUrl: String?, remoteUrl: String?) {
        guard var cfg = hostConfig else { return }
        cfg.lanUrl = normalizeBaseUrl(lanUrl)
        cfg.remoteUrl = normalizeBaseUrl(remoteUrl)
        hostConfig = cfg
        KeychainStore.saveHostConfig(cfg)
        Task { await connect() }
    }

    func unpair() {
        isStopped = true
        disconnectSocket()
        KeychainStore.clearAll()
        hostConfig = nil
        token = nil
        activeBaseUrl = nil
        transport = .disconnected
        agents = []
        workspaces = []
        sessions = []
        approvals = []
        eventsBySession = [:]
        timelineBySession = [:]
    }

    // MARK: - Smart Connection (LAN -> Cloudflare Tunnel Failover)

    func connect() async {
        guard var cfg = hostConfig, token != nil else {
            transport = .disconnected
            return
        }

        // If Bonjour discovered an updated LAN IP for this Mac, refresh cached lanUrl
        if let matchedMac = bonjour.discoveredMacs.first(where: { $0.hostId == cfg.hostId || $0.name == cfg.hostName }) {
            if cfg.lanUrl != matchedMac.urlString {
                cfg.lanUrl = matchedMac.urlString
                hostConfig = cfg
                KeychainStore.saveHostConfig(cfg)
            }
        }

        disconnectSocket()
        transport = .connecting
        lastError = nil

        // 1. Try LAN first (fast 1.5s probe)
        if let lan = cfg.lanUrl, await probeHealth(baseUrl: lan, timeout: 1.5) {
            activeBaseUrl = lan
            transport = .lan
            await refreshHostAndState()
            openWebSocket(baseUrl: lan)
            return
        }

        // 2. Fallback to Cloudflare Tunnel remote URL
        if let remote = cfg.remoteUrl, await probeHealth(baseUrl: remote, timeout: 5.0) {
            activeBaseUrl = remote
            transport = .tunnel
            await refreshHostAndState()
            openWebSocket(baseUrl: remote)
            return
        }

        transport = .failed("无法连接 Mac（请确认 Rein Host 已启动）")
        scheduleReconnect()
    }

    private func probeHealth(baseUrl: String, timeout: TimeInterval) async -> Bool {
        guard let url = URL(string: "\(baseUrl)/health") else { return false }
        var req = URLRequest(url: url)
        req.timeoutInterval = timeout
        do {
            let (data, resp) = try await urlSession.data(for: req)
            guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else { return false }
            let health = try JSONDecoder().decode(HealthResponse.self, from: data)
            return health.ok
        } catch {
            return false
        }
    }

    // MARK: - WebSocket Stream

    private func openWebSocket(baseUrl: String) {
        guard let token else { return }
        let wsUrlString = baseUrl
            .replacingOccurrences(of: "https://", with: "wss://")
            .replacingOccurrences(of: "http://", with: "ws://") + "/ws"

        guard let wsUrl = URL(string: wsUrlString) else { return }
        var req = URLRequest(url: wsUrl)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

        let task = urlSession.webSocketTask(with: req)
        self.wsTask = task
        task.resume()

        // Send explicit auth + wildcard subscription
        sendWsJson(["type": "auth", "token": token])
        sendWsJson(["type": "subscribe"])
        if let activeSid = activeSessionId {
            let lastSeq = eventsBySession[activeSid]?.last?.seq ?? 0
            sendWsJson(["type": "subscribe", "sessionId": activeSid, "afterSeq": lastSeq])
        }

        wsReceiveTask?.cancel()
        wsReceiveTask = Task { [weak self] in
            await self?.receiveLoop(task: task)
        }

        pingTask?.cancel()
        pingTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(25))
                guard let self, self.wsTask != nil else { break }
                self.sendWsJson(["type": "ping"])
            }
        }
    }

    private func receiveLoop(task: URLSessionWebSocketTask) async {
        while !Task.isCancelled {
            do {
                let message = try await task.receive()
                switch message {
                case .string(let text):
                    handleWsText(text)
                case .data(let data):
                    if let text = String(data: data, encoding: .utf8) {
                        handleWsText(text)
                    }
                @unknown default:
                    break
                }
            } catch {
                if !Task.isCancelled && !isStopped {
                    transport = .failed("实时流断开，正在重连...")
                    scheduleReconnect()
                }
                break
            }
        }
    }

    private func handleWsText(_ text: String) {
        guard let data = text.data(using: .utf8),
              let envelope = try? JSONDecoder().decode(WsServerEnvelope.self, from: data) else {
            return
        }

        switch envelope.type {
        case "snapshot":
            if let list = envelope.sessions {
                sessions = list
            }
            if let pending = envelope.approvals {
                approvals = pending
            }

        case "session.updated":
            if let updated = envelope.session {
                upsertSession(updated)
            }

        case "event":
            if let event = envelope.event {
                appendEvent(event)
                if event.type == .turnCompleted,
                   let session = sessions.first(where: { $0.id == event.sessionId }) {
                    LocalNotifier.notifySessionCompleted(session)
                }
            }

        case "approval.requested":
            if let approval = envelope.approval {
                upsertApproval(approval)
                LocalNotifier.notifyApproval(approval)
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            }

        case "approval.resolved":
            if let approval = envelope.approval {
                upsertApproval(approval)
            }

        case "auth.error":
            lastError = envelope.message ?? "设备鉴权失败，请重新配对"
            transport = .failed(lastError!)

        default:
            break
        }
    }

    private func sendWsJson(_ dict: [String: Any]) {
        guard let wsTask,
              let data = try? JSONSerialization.data(withJSONObject: dict),
              let str = String(data: data, encoding: .utf8) else {
            return
        }
        wsTask.send(.string(str)) { _ in }
    }

    private func disconnectSocket() {
        reconnectTask?.cancel()
        reconnectTask = nil
        pingTask?.cancel()
        pingTask = nil
        wsReceiveTask?.cancel()
        wsReceiveTask = nil
        wsTask?.cancel(with: .goingAway, reason: nil)
        wsTask = nil
    }

    private func scheduleReconnect() {
        guard !isStopped, isPaired else { return }
        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard let self, !Task.isCancelled, !self.isStopped else { return }
            await self.connect()
        }
    }

    // MARK: - REST Operations

    func refreshHostAndState() async {
        do {
            let overview: HostOverviewResponse = try await request("GET", "/api/v1/host")
            agents = overview.agents
            workspaces = overview.workspaces
            if var cfg = hostConfig {
                cfg.hostName = overview.hostName
                if let r = normalizeBaseUrl(overview.remoteUrl) { cfg.remoteUrl = r }
                if let l = normalizeBaseUrl(overview.lanUrl) { cfg.lanUrl = l }
                hostConfig = cfg
                KeychainStore.saveHostConfig(cfg)
            }

            let sessResp: SessionsListResponse = try await request("GET", "/api/v1/sessions")
            sessions = sessResp.sessions

            let apprResp: ApprovalsListResponse = try await request("GET", "/api/v1/approvals?status=pending")
            approvals = apprResp.approvals
            lastError = nil
        } catch {
            lastError = error.localizedDescription
        }
    }

    func openSession(_ sessionId: String) async {
        activeSessionId = sessionId
        let lastSeq = eventsBySession[sessionId]?.last?.seq ?? 0
        do {
            let resp: EventsListResponse = try await request("GET", "/api/v1/sessions/\(sessionId)/events?afterSeq=\(lastSeq)")
            for evt in resp.events {
                appendEvent(evt)
            }
            sendWsJson(["type": "subscribe", "sessionId": sessionId, "afterSeq": eventsBySession[sessionId]?.last?.seq ?? 0])
        } catch {
            lastError = error.localizedDescription
        }
    }

    func closeSessionView(_ sessionId: String) {
        if activeSessionId == sessionId {
            activeSessionId = nil
        }
    }

    func createSession(agentId: String, workspaceId: String, title: String?, prompt: String?) async throws -> SessionSummary {
        var payload: [String: Any] = [
            "agentId": agentId,
            "workspaceId": workspaceId,
        ]
        if let title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["title"] = title
        }
        if let prompt, !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["prompt"] = prompt
        }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let resp: CreateSessionResponse = try await request("POST", "/api/v1/sessions", body: body)
        upsertSession(resp.session)
        return resp.session
    }

    func sendTurn(sessionId: String, prompt: String) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["prompt": prompt])
        let _: EmptyResponse = try await request("POST", "/api/v1/sessions/\(sessionId)/turns", body: body)
    }

    func cancelTurn(sessionId: String) async {
        let _: EmptyResponse? = try? await request("POST", "/api/v1/sessions/\(sessionId)/cancel")
    }

    func deleteSession(_ sessionId: String) async {
        let _: EmptyResponse? = try? await request("DELETE", "/api/v1/sessions/\(sessionId)")
        sessions.removeAll { $0.id == sessionId }
        eventsBySession.removeValue(forKey: sessionId)
        timelineBySession.removeValue(forKey: sessionId)
        approvals.removeAll { $0.sessionId == sessionId }
    }

    func decideApproval(approvalId: String, optionId: String) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["optionId": optionId])
        let resp: ApprovalDecisionResponse = try await request("POST", "/api/v1/approvals/\(approvalId)/decision", body: body)
        upsertApproval(resp.approval)
        UINotificationFeedbackGenerator().notificationOccurred(.success)
    }

    func addWorkspace(path: String, name: String?) async throws {
        var payload: [String: Any] = ["path": path]
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["name"] = name
        }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let resp: WorkspaceResponse = try await request("POST", "/api/v1/workspaces", body: body)
        if !workspaces.contains(where: { $0.id == resp.workspace.id }) {
            workspaces.append(resp.workspace)
        }
    }

    // MARK: - Helpers

    private struct EmptyResponse: Decodable {}

    private func request<T: Decodable>(_ method: String, _ path: String, body: Data? = nil) async throws -> T {
        guard let base = activeBaseUrl ?? hostConfig?.lanUrl ?? hostConfig?.remoteUrl,
              let token,
              let url = URL(string: "\(base)\(path)") else {
            throw NSError(domain: "Rein", code: 401, userInfo: [NSLocalizedDescriptionKey: "未连接到 Mac"])
        }

        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = body
        }

        let (data, resp) = try await urlSession.data(for: req)
        guard let http = resp as? HTTPURLResponse else {
            throw NSError(domain: "Rein", code: 0, userInfo: [NSLocalizedDescriptionKey: "无效的网络响应"])
        }
        guard (200..<300).contains(http.statusCode) else {
            let apiErr = (try? JSONDecoder().decode(ApiErrorResponse.self, from: data))?.error
            throw NSError(domain: "Rein", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: apiErr ?? "请求失败 (HTTP \(http.statusCode))"])
        }

        if T.self == EmptyResponse.self {
            return EmptyResponse() as! T
        }
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func upsertSession(_ session: SessionSummary) {
        if let idx = sessions.firstIndex(where: { $0.id == session.id }) {
            sessions[idx] = session
        } else {
            sessions.insert(session, at: 0)
        }
        sessions.sort { $0.updatedAt > $1.updatedAt }
    }

    private func upsertApproval(_ approval: ApprovalRequest) {
        if let idx = approvals.firstIndex(where: { $0.id == approval.id }) {
            approvals[idx] = approval
        } else {
            approvals.insert(approval, at: 0)
        }
    }

    private func appendEvent(_ event: SessionEvent) {
        var list = eventsBySession[event.sessionId] ?? []
        if list.contains(where: { $0.seq == event.seq }) {
            return
        }
        let isSequential = list.last.map { event.seq > $0.seq } ?? true
        list.append(event)
        if isSequential {
            eventsBySession[event.sessionId] = list
            var timeline = timelineBySession[event.sessionId] ?? []
            TimelineItem.apply(event, to: &timeline)
            timelineBySession[event.sessionId] = timeline
        } else {
            list.sort { $0.seq < $1.seq }
            eventsBySession[event.sessionId] = list
            timelineBySession[event.sessionId] = TimelineItem.project(from: list)
        }
    }

    private func normalizeBaseUrl(_ raw: String?) -> String? {
        guard var trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        if !trimmed.hasPrefix("http://") && !trimmed.hasPrefix("https://") {
            trimmed = "https://\(trimmed)"
        }
        return trimmed
    }
}
