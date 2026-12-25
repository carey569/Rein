import SwiftUI

struct SessionsListView: View {
    @Environment(ReinStore.self) private var store
    @Binding var selectedTab: Int

    @State private var showNewSession = false
    @State private var navigationPath = NavigationPath()

    private var activeSessions: [SessionSummary] {
        store.sessions.filter { $0.status == .running || $0.status == .waitingApproval }
    }

    private var otherSessions: [SessionSummary] {
        store.sessions.filter { $0.status != .running && $0.status != .waitingApproval }
    }

    var body: some View {
        NavigationStack(path: $navigationPath) {
            List {
                // Connection status header card
                Section {
                    HStack(spacing: 12) {
                        ZStack {
                            Circle()
                                .fill(transportColor.opacity(0.16))
                                .frame(width: 38, height: 38)
                            Image(systemName: store.transport == .tunnel ? "globe" : "laptopcomputer")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(transportColor)
                        }

                        VStack(alignment: .leading, spacing: 3) {
                            Text(store.hostConfig?.hostName ?? "Mac")
                                .font(.headline)
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(transportColor)
                                    .frame(width: 7, height: 7)
                                Text(store.transport.label)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }

                        Spacer()

                        Button {
                            Task { await store.connect() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.subheadline.weight(.medium))
                                .padding(8)
                                .background(Color(.tertiarySystemFill), in: Circle())
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.vertical, 2)
                }

                // Pending approval callout
                if !store.pendingApprovals.isEmpty {
                    Section {
                        Button {
                            selectedTab = 1
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "exclamationmark.shield.fill")
                                    .font(.title2)
                                    .foregroundStyle(.orange)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("有 \(store.pendingApprovals.count) 项操作等待你的审批")
                                        .font(.headline)
                                        .foregroundStyle(.primary)
                                    Text(store.pendingApprovals.first?.title ?? "")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.vertical, 4)
                        }
                    }
                }

                if !activeSessions.isEmpty {
                    Section("进行中") {
                        ForEach(activeSessions) { session in
                            NavigationLink(value: session.id) {
                                SessionRow(session: session)
                            }
                        }
                    }
                }

                Section(activeSessions.isEmpty ? "全部任务会话" : "最近会话") {
                    if otherSessions.isEmpty && activeSessions.isEmpty {
                        ContentUnavailableView(
                            "还没有任务",
                            systemImage: "terminal",
                            description: Text("点击右上角 + 派发一个新任务给 Antigravity、Codex 或 DeepSeek Harness。")
                        )
                    } else {
                        ForEach(otherSessions) { session in
                            NavigationLink(value: session.id) {
                                SessionRow(session: session)
                            }
                        }
                        .onDelete { offsets in
                            for idx in offsets {
                                let id = otherSessions[idx].id
                                Task { await store.deleteSession(id) }
                            }
                        }
                    }
                }
            }
            .refreshable {
                await store.refreshHostAndState()
            }
            .navigationTitle("Rein")
            .navigationDestination(for: String.self) { sessionId in
                SessionDetailView(sessionId: sessionId)
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        showNewSession = true
                    } label: {
                        Image(systemName: "square.and.pencil")
                            .font(.body.weight(.semibold))
                    }
                    .disabled(!store.transport.isConnected)
                }
            }
            .sheet(isPresented: $showNewSession) {
                NewSessionSheet { created in
                    navigationPath.append(created.id)
                }
            }
            .onChange(of: store.deepLinkSessionId) { _, newId in
                if let sid = newId {
                    selectedTab = 0
                    navigationPath.append(sid)
                    store.deepLinkSessionId = nil
                }
            }
        }
    }

    private var transportColor: Color {
        switch store.transport {
        case .lan: return .green
        case .tunnel: return .blue
        case .connecting: return .orange
        case .disconnected, .failed: return .red
        }
    }
}

private struct SessionRow: View {
    let session: SessionSummary

    private var agentTint: Color {
        switch session.agentId {
        case "antigravity": return .indigo
        case "codex": return .green
        case "deepseek-harness": return .blue
        default: return .purple
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill(agentTint.opacity(0.14))
                    .frame(width: 40, height: 40)
                Image(systemName: session.agentId == "mock" ? "wand.and.stars" : "cpu.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(agentTint)
            }
            .padding(.top, 2)

            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .center, spacing: 6) {
                    Text(session.title)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    Spacer()
                    StatusBadge(status: session.status, pendingCount: session.pendingApprovalCount)
                }

                if let preview = session.lastMessagePreview, !preview.isEmpty {
                    Text(preview)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }

                HStack(spacing: 6) {
                    Text(session.agentName)
                        .foregroundStyle(agentTint)
                        .fontWeight(.medium)
                    Text("·")
                    Label(session.workspaceName, systemImage: "folder")
                        .lineLimit(1)
                    Spacer()
                    Text(Self.relativeTime(from: session.updatedAt))
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 4)
    }

    private static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let fallbackIsoFormatter = ISO8601DateFormatter()

    private static let relativeFormatter: RelativeDateTimeFormatter = {
        let f = RelativeDateTimeFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.unitsStyle = .abbreviated
        return f
    }()

    private static func relativeTime(from iso: String) -> String {
        guard let date = isoFormatter.date(from: iso) ?? fallbackIsoFormatter.date(from: iso) else {
            return ""
        }
        if abs(date.timeIntervalSinceNow) < 45 {
            return "刚刚"
        }
        return relativeFormatter.localizedString(for: date, relativeTo: Date())
    }
}

struct StatusBadge: View {
    let status: SessionStatus
    var pendingCount: Int = 0

    var body: some View {
        let (color, text): (Color, String) = {
            switch status {
            case .running: return (.blue, "运行中")
            case .waitingApproval: return (.orange, pendingCount > 1 ? "待审批(\(pendingCount))" : "待审批")
            case .error: return (.red, "出错")
            case .idle: return (.secondary, "空闲")
            case .closed: return (.secondary, "已关闭")
            }
        }()

        HStack(spacing: 4) {
            if status == .running {
                ProgressView()
                    .controlSize(.mini)
                    .tint(color)
            }
            Text(text)
        }
        .font(.caption2.weight(.semibold))
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(color.opacity(0.14), in: Capsule())
        .foregroundStyle(color)
    }
}

private struct NewSessionSheet: View {
    @Environment(ReinStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let onCreated: (SessionSummary) -> Void

    @State private var selectedAgentId = ""
    @State private var selectedWorkspaceId = ""
    @State private var prompt = ""
    @State private var isCreating = false
    @State private var errorMessage: String?
    @FocusState private var isPromptFocused: Bool

    var body: some View {
        NavigationStack {
            Form {
                Section("选择 Agent") {
                    ForEach(store.agents) { agent in
                        Button {
                            selectedAgentId = agent.id
                            isPromptFocused = false
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(agent.displayName)
                                        .font(.body.weight(.medium))
                                        .foregroundStyle(agent.available ? .primary : .secondary)
                                    Text(agent.available ? agent.command : (agent.reason ?? "未安装"))
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                if !agent.available {
                                    Text("未安装")
                                        .font(.caption2)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Color(.tertiarySystemFill), in: Capsule())
                                        .foregroundStyle(.secondary)
                                } else if selectedAgentId == agent.id {
                                    Image(systemName: "checkmark.circle.fill")
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                        }
                        .disabled(!agent.available)
                    }
                }

                Section("选择项目目录 (Workspace)") {
                    if store.workspaces.isEmpty {
                        Text("暂无已配置目录，请先在设置或 Mac CLI 添加 workspace")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    } else {
                        Picker("工作区", selection: $selectedWorkspaceId) {
                            ForEach(store.workspaces) { ws in
                                Text(ws.gitBranch != nil ? "\(ws.name) (\(ws.gitBranch!))" : ws.name)
                                    .tag(ws.id)
                            }
                        }
                        .pickerStyle(.inline)
                        .labelsHidden()
                    }
                }

                Section("任务指令 (可选)") {
                    TextField("例如：检查测试失败原因并修复...", text: $prompt, axis: .vertical)
                        .focused($isPromptFocused)
                        .lineLimit(3...6)
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .foregroundStyle(.red)
                            .font(.subheadline)
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("新建任务")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        isPromptFocused = false
                        Task { await create() }
                    } label: {
                        if isCreating {
                            ProgressView()
                        } else {
                            Text("启动")
                                .bold()
                        }
                    }
                    .disabled(isCreating || selectedAgentId.isEmpty || selectedWorkspaceId.isEmpty)
                }
            }
            .onAppear {
                if selectedAgentId.isEmpty {
                    selectedAgentId = store.agents.first(where: { $0.available && $0.id != "mock" })?.id
                        ?? store.agents.first(where: { $0.available })?.id
                        ?? ""
                }
                if selectedWorkspaceId.isEmpty {
                    selectedWorkspaceId = store.workspaces.first?.id ?? ""
                }
            }
        }
    }

    private func create() async {
        isCreating = true
        errorMessage = nil
        do {
            let session = try await store.createSession(
                agentId: selectedAgentId,
                workspaceId: selectedWorkspaceId,
                title: nil,
                prompt: prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : prompt
            )
            dismiss()
            onCreated(session)
        } catch {
            errorMessage = error.localizedDescription
        }
        isCreating = false
    }
}
