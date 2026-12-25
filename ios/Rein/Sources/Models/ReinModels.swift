import Foundation

// MARK: - Enums

enum AgentProtocol: String, Codable, Hashable {
    case acp
    case codexAppServer = "codex-app-server"
    case mock
}

enum SessionStatus: String, Codable, Hashable {
    case idle
    case running
    case waitingApproval = "waiting_approval"
    case error
    case closed

    var displayText: String {
        switch self {
        case .idle: return "空闲"
        case .running: return "运行中"
        case .waitingApproval: return "待审批"
        case .error: return "出错"
        case .closed: return "已关闭"
        }
    }
}

enum ApprovalKind: String, Codable, Hashable {
    case command
    case fileEdit = "file_edit"
    case tool
    case other

    var displayText: String {
        switch self {
        case .command: return "终端命令"
        case .fileEdit: return "文件修改"
        case .tool: return "工具调用"
        case .other: return "操作确认"
        }
    }
}

enum ApprovalOptionKind: String, Codable, Hashable {
    case allowOnce = "allow_once"
    case allowAlways = "allow_always"
    case rejectOnce = "reject_once"
    case rejectAlways = "reject_always"

    var isAllow: Bool {
        self == .allowOnce || self == .allowAlways
    }
}

enum ApprovalStatus: String, Codable, Hashable {
    case pending
    case approved
    case rejected
    case expired
    case cancelled
}

enum SessionEventType: String, Codable, Hashable {
    case sessionStatus = "session.status"
    case turnStarted = "turn.started"
    case turnCompleted = "turn.completed"
    case turnFailed = "turn.failed"
    case turnCancelled = "turn.cancelled"
    case messageUser = "message.user"
    case messageDelta = "message.delta"
    case messageCompleted = "message.completed"
    case thoughtDelta = "thought.delta"
    case toolStarted = "tool.started"
    case toolUpdate = "tool.update"
    case toolCompleted = "tool.completed"
    case approvalRequested = "approval.requested"
    case approvalResolved = "approval.resolved"
    case error
}

// MARK: - Domain Entities

struct AgentInfo: Codable, Identifiable, Hashable {
    let id: String
    let displayName: String
    let `protocol`: AgentProtocol
    let available: Bool
    let command: String
    let version: String?
    let reason: String?
    let supportsApproval: Bool
}

struct Workspace: Codable, Identifiable, Hashable {
    let id: String
    let name: String
    let path: String
    let gitBranch: String?
}

struct ApprovalOption: Codable, Identifiable, Hashable {
    let id: String
    let label: String
    let kind: ApprovalOptionKind
}

struct ApprovalRequest: Codable, Identifiable, Hashable {
    let id: String
    let sessionId: String
    let agentId: String
    let agentName: String
    let workspaceName: String
    let kind: ApprovalKind
    let title: String
    let summary: String
    let command: String?
    let filePath: String?
    let diff: String?
    let options: [ApprovalOption]
    var status: ApprovalStatus
    var selectedOptionId: String?
    let createdAt: String
    var resolvedAt: String?
}

struct SessionSummary: Codable, Identifiable, Hashable {
    let id: String
    var title: String
    let agentId: String
    let agentName: String
    let workspaceId: String
    let workspaceName: String
    let workspacePath: String
    var status: SessionStatus
    var lastMessagePreview: String?
    var lastSeq: Int
    var pendingApprovalCount: Int
    let createdAt: String
    var updatedAt: String
}

struct SessionEventPayload: Codable, Hashable {
    let status: SessionStatus?
    let turnId: String?
    let messageId: String?
    let text: String?
    let toolCallId: String?
    let toolName: String?
    let toolKind: String?
    let toolStatus: String?
    let command: String?
    let output: String?
    let filePath: String?
    let diff: String?
    let approval: ApprovalRequest?
    let approvalId: String?
    let optionId: String?
    let decisionStatus: ApprovalStatus?
    let error: String?
}

struct SessionEvent: Codable, Identifiable, Hashable {
    let seq: Int
    let id: String
    let sessionId: String
    let timestamp: String
    let type: SessionEventType
    let payload: SessionEventPayload
}

// MARK: - REST Payloads

struct HealthResponse: Codable {
    let ok: Bool
    let hostId: String
    let hostName: String
    let version: String
}

struct PairExchangeRequest: Codable {
    let code: String
    let deviceName: String
    let platform: String
}

struct PairExchangeResponse: Codable {
    let deviceId: String
    let token: String
    let hostId: String
    let hostName: String
    let remoteUrl: String?
}

struct HostOverviewResponse: Codable {
    let hostId: String
    let hostName: String
    let version: String
    let lanUrl: String?
    let remoteUrl: String?
    let agents: [AgentInfo]
    let workspaces: [Workspace]
}

struct SessionsListResponse: Codable {
    let sessions: [SessionSummary]
}

struct CreateSessionResponse: Codable {
    let session: SessionSummary
}

struct EventsListResponse: Codable {
    let events: [SessionEvent]
}

struct ApprovalsListResponse: Codable {
    let approvals: [ApprovalRequest]
}

struct ApprovalDecisionResponse: Codable {
    let approval: ApprovalRequest
}

struct WorkspaceResponse: Codable {
    let workspace: Workspace
}

struct ApiErrorResponse: Codable {
    let error: String
}

// MARK: - WebSocket Frames

struct WsServerEnvelope: Decodable {
    let type: String
    let hostId: String?
    let hostName: String?
    let deviceId: String?
    let message: String?
    let sessions: [SessionSummary]?
    let approvals: [ApprovalRequest]?
    let event: SessionEvent?
    let session: SessionSummary?
    let approval: ApprovalRequest?
}

// MARK: - Connection Config & Pairing URI

struct HostConnectionConfig: Codable, Equatable {
    var hostId: String
    var hostName: String
    var deviceId: String
    var lanUrl: String?
    var remoteUrl: String?
}

struct DiscoveredMac: Identifiable, Hashable {
    let id: String
    let name: String
    let host: String
    let port: Int
    let hostId: String?

    var urlString: String {
        "http://\(host):\(port)"
    }
}

struct ParsedPairingURI {
    let hostId: String?
    let hostName: String?
    let code: String
    let lanUrl: String?
    let remoteUrl: String?

    static func parse(_ raw: String) -> ParsedPairingURI? {
        guard let components = URLComponents(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              components.scheme == "rein",
              components.host == "pair" else {
            return nil
        }
        let items = Dictionary(
            uniqueKeysWithValues: (components.queryItems ?? []).compactMap { item -> (String, String)? in
                guard let value = item.value else { return nil }
                return (item.name, value)
            }
        )
        guard let code = items["code"], !code.isEmpty else { return nil }
        return ParsedPairingURI(
            hostId: items["hostId"],
            hostName: items["name"],
            code: code,
            lanUrl: items["lan"],
            remoteUrl: items["remote"]
        )
    }
}

// MARK: - Timeline Projection

struct ToolCallEntry: Identifiable, Hashable {
    let id: String
    var name: String
    var command: String?
    var filePath: String?
    var output: String?
    var status: String

    /// Compact single-line display title without duplicating command or long home paths
    var compactTitle: String {
        if let fp = filePath, !fp.isEmpty {
            let cleanName = URL(fileURLWithPath: fp).lastPathComponent
            if name.lowercased().hasPrefix("file ") || name.lowercased().contains("read") {
                return "读取 \(cleanName)"
            }
            if name.lowercased().contains("edit") || name.lowercased().contains("write") {
                return "编辑 \(cleanName)"
            }
            return cleanName
        }
        let firstLine = (command ?? name)
            .components(separatedBy: .newlines)
            .first?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? name
        if firstLine.lowercased().contains("ask_question") {
            return "发起选项确认"
        }
        if firstLine.lowercased().hasPrefix("file ") {
            let pathPart = String(firstLine.dropFirst(5)).trimmingCharacters(in: .whitespaces)
            return "读取 \(URL(fileURLWithPath: pathPart).lastPathComponent)"
        }
        return firstLine
    }

    var iconName: String {
        if name.lowercased().contains("ask_question") {
            return "checklist"
        }
        if filePath != nil || name.lowercased().hasPrefix("file ") {
            return "doc.text"
        }
        if command != nil || name.contains("&&") || name.hasPrefix("ls ") || name.hasPrefix("git ") {
            return "terminal"
        }
        return "wrench.and.screwdriver"
    }
}

enum TimelineItem: Identifiable, Hashable {
    case userMessage(id: String, text: String, timestamp: String)
    case assistantMessage(id: String, text: String, timestamp: String)
    case thought(id: String, text: String)
    case toolGroup(id: String, tools: [ToolCallEntry])
    case approvalRecord(id: String, title: String, status: ApprovalStatus, command: String?)
    case errorBanner(id: String, message: String)

    var id: String {
        switch self {
        case .userMessage(let id, _, _),
             .assistantMessage(let id, _, _),
             .thought(let id, _),
             .toolGroup(let id, _),
             .approvalRecord(let id, _, _, _),
             .errorBanner(let id, _):
            return id
        }
    }

    static func project(from events: [SessionEvent]) -> [TimelineItem] {
        var items: [TimelineItem] = []

        for event in events {
            switch event.type {
            case .messageUser:
                if let text = event.payload.text {
                    items.append(.userMessage(id: event.id, text: text, timestamp: event.timestamp))
                }

            case .thoughtDelta:
                guard let delta = event.payload.text, !delta.isEmpty else { continue }
                if case .thought(let id, let existing) = items.last {
                    items[items.count - 1] = .thought(id: id, text: existing + delta)
                } else {
                    items.append(.thought(id: event.id, text: delta))
                }

            case .messageDelta:
                guard let delta = event.payload.text, !delta.isEmpty else { continue }
                let msgKey = event.payload.messageId ?? event.id
                if case .assistantMessage(let id, let existing, let ts) = items.last, id == msgKey {
                    items[items.count - 1] = .assistantMessage(id: id, text: existing + delta, timestamp: ts)
                } else if case .assistantMessage(let id, let existing, let ts) = items.last, event.payload.messageId == nil {
                    items[items.count - 1] = .assistantMessage(id: id, text: existing + delta, timestamp: ts)
                } else {
                    items.append(.assistantMessage(id: msgKey, text: delta, timestamp: event.timestamp))
                }

            case .toolStarted:
                let callId = event.payload.toolCallId ?? event.id
                let entry = ToolCallEntry(
                    id: callId,
                    name: event.payload.toolName ?? "Tool",
                    command: event.payload.command,
                    filePath: event.payload.filePath,
                    output: event.payload.output,
                    status: "running"
                )
                if case .toolGroup(let groupId, var tools) = items.last {
                    if let existingIdx = tools.firstIndex(where: { $0.id == callId }) {
                        tools[existingIdx] = entry
                    } else {
                        tools.append(entry)
                    }
                    items[items.count - 1] = .toolGroup(id: groupId, tools: tools)
                } else {
                    items.append(.toolGroup(id: callId, tools: [entry]))
                }

            case .toolUpdate, .toolCompleted:
                let callId = event.payload.toolCallId ?? event.id
                let newStatus = event.type == .toolCompleted ? (event.payload.toolStatus ?? "completed") : (event.payload.toolStatus ?? "running")
                var updatedExisting = false
                for idx in items.indices.reversed() {
                    if case .toolGroup(let groupId, var tools) = items[idx],
                       let tIdx = tools.firstIndex(where: { $0.id == callId }) {
                        let prev = tools[tIdx]
                        let mergedOut: String?
                        if let out = event.payload.output, !out.isEmpty {
                            mergedOut = (prev.output ?? "").isEmpty ? out : "\(prev.output!)\n\(out)"
                        } else {
                            mergedOut = prev.output
                        }
                        tools[tIdx] = ToolCallEntry(
                            id: callId,
                            name: event.payload.toolName ?? prev.name,
                            command: event.payload.command ?? prev.command,
                            filePath: event.payload.filePath ?? prev.filePath,
                            output: mergedOut,
                            status: newStatus
                        )
                        items[idx] = .toolGroup(id: groupId, tools: tools)
                        updatedExisting = true
                        break
                    }
                }
                if !updatedExisting {
                    let entry = ToolCallEntry(
                        id: callId,
                        name: event.payload.toolName ?? "Tool",
                        command: event.payload.command,
                        filePath: event.payload.filePath,
                        output: event.payload.output,
                        status: newStatus
                    )
                    if case .toolGroup(let groupId, var tools) = items.last {
                        tools.append(entry)
                        items[items.count - 1] = .toolGroup(id: groupId, tools: tools)
                    } else {
                        items.append(.toolGroup(id: callId, tools: [entry]))
                    }
                }

            case .approvalRequested:
                if let approval = event.payload.approval {
                    items.append(.approvalRecord(id: approval.id, title: approval.title, status: .pending, command: approval.command))
                }

            case .approvalResolved:
                let aid = event.payload.approvalId ?? event.payload.approval?.id ?? event.id
                let status = event.payload.decisionStatus ?? event.payload.approval?.status ?? .approved
                if let idx = items.lastIndex(where: { $0.id == aid }),
                   case .approvalRecord(_, let title, _, let cmd) = items[idx] {
                    items[idx] = .approvalRecord(id: aid, title: title, status: status, command: cmd)
                }

            case .turnFailed, .error:
                if let err = event.payload.error {
                    items.append(.errorBanner(id: event.id, message: err))
                }

            default:
                break
            }
        }

        return items
    }
}
