import SwiftUI
import UIKit

struct SessionDetailView: View {
    @Environment(ReinStore.self) private var store
    let sessionId: String

    @State private var inputText = ""
    @State private var isSending = false
    @State private var busyApprovalId: String?
    @State private var didInitialScroll = false
    @FocusState private var isComposerFocused: Bool

    private var session: SessionSummary? {
        store.sessions.first { $0.id == sessionId }
    }

    private var events: [SessionEvent] {
        store.eventsBySession[sessionId] ?? []
    }

    private var timelineItems: [TimelineItem] {
        store.timelineBySession[sessionId] ?? []
    }

    private var sessionPendingApprovals: [ApprovalRequest] {
        store.pendingApprovals.filter { $0.sessionId == sessionId }
    }

    private var isBusy: Bool {
        session?.status == .running || session?.status == .waitingApproval
    }

    private var lastEventSeq: Int {
        events.last?.seq ?? 0
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 22) {
                    if timelineItems.isEmpty {
                        SessionEmptyStarterView(
                            agentName: session?.agentName ?? "Agent",
                            workspaceName: session?.workspaceName ?? "工作区"
                        ) { quickPrompt in
                            inputText = quickPrompt
                            Task { await send() }
                        }
                    } else {
                        ForEach(timelineItems) { item in
                            TimelineRowView(
                                item: item,
                                agentName: session?.agentName ?? "Agent",
                                isStreamingLatest: isBusy && item.id == timelineItems.last?.id,
                                isLatestInteractive: !isBusy && item.id == timelineItems.last?.id,
                                onSubmitQuestionAnswer: { answer in
                                    Task { await sendQuickAnswer(answer) }
                                }
                            )
                            .id(item.id)
                        }
                    }

                    if session?.status == .running {
                        StreamingIndicatorView(agentName: session?.agentName ?? "Agent")
                            .id("bottom-anchor")
                    } else {
                        Color.clear
                            .frame(height: 8)
                            .id("bottom-anchor")
                    }
                }
                .padding(.horizontal, 18)
                .padding(.top, 14)
                .padding(.bottom, 28)
            }
            .scrollDismissesKeyboard(.interactively)
            .scrollEdgeEffectStyle(.soft, for: .all)
            .defaultScrollAnchor(.bottom)
            .background(Color(.systemBackground))
            .contentShape(Rectangle())
            .onTapGesture {
                if isComposerFocused {
                    isComposerFocused = false
                }
            }
            .onAppear {
                if !timelineItems.isEmpty {
                    proxy.scrollTo("bottom-anchor", anchor: .bottom)
                }
            }
            .task {
                await store.openSession(sessionId)
                try? await Task.sleep(for: .milliseconds(60))
                proxy.scrollTo("bottom-anchor", anchor: .bottom)
                didInitialScroll = true
            }
            .onChange(of: lastEventSeq) { _, _ in
                if didInitialScroll {
                    withAnimation(.easeOut(duration: 0.18)) {
                        proxy.scrollTo("bottom-anchor", anchor: .bottom)
                    }
                } else {
                    proxy.scrollTo("bottom-anchor", anchor: .bottom)
                }
            }
            .onChange(of: isComposerFocused) { _, focused in
                if focused {
                    Task {
                        try? await Task.sleep(for: .milliseconds(150))
                        withAnimation(.easeOut(duration: 0.2)) {
                            proxy.scrollTo("bottom-anchor", anchor: .bottom)
                        }
                    }
                }
            }
        }
        // Native Liquid Glass floating controls over soft-feathered scroll content
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 10) {
                if let approval = sessionPendingApprovals.first {
                    ApprovalCardView(
                        approval: approval,
                        isBusy: busyApprovalId == approval.id,
                        useGlassSurface: true,
                        onDecide: { optionId in
                            isComposerFocused = false
                            Task {
                                busyApprovalId = approval.id
                                try? await store.decideApproval(approvalId: approval.id, optionId: optionId)
                                busyApprovalId = nil
                            }
                        }
                    )
                    .padding(.horizontal, 14)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                }

                LiquidGlassComposerBar(
                    text: $inputText,
                    isFocused: $isComposerFocused,
                    placeholder: "给 \(session?.agentName ?? "Agent") 发消息...",
                    isRunning: isBusy,
                    isSending: isSending,
                    onSend: { Task { await send() } },
                    onStop: { Task { await store.cancelTurn(sessionId: sessionId) } }
                )
            }
            .padding(.top, 6)
            .padding(.bottom, 8)
        }
        .toolbar(.hidden, for: .tabBar)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    Text(session?.title ?? "会话")
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    if let session {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(statusColor(session.status))
                                .frame(width: 6, height: 6)
                            Text("\(session.agentName) · \(session.workspaceName)")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                }
                .frame(maxWidth: 220)
            }
        }
        .onDisappear {
            isComposerFocused = false
            store.closeSessionView(sessionId)
        }
    }

    private func statusColor(_ status: SessionStatus) -> Color {
        switch status {
        case .running: return .blue
        case .waitingApproval: return .orange
        case .error: return .red
        case .idle, .closed: return .green
        }
    }

    private func send() async {
        let prompt = inputText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else { return }
        inputText = ""
        isComposerFocused = false
        isSending = true
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        try? await store.sendTurn(sessionId: sessionId, prompt: prompt)
        isSending = false
    }

    private func sendQuickAnswer(_ answer: String) async {
        isComposerFocused = false
        isSending = true
        try? await store.sendTurn(sessionId: sessionId, prompt: answer)
        isSending = false
    }
}

// MARK: - Native iOS 26/27 Liquid Glass Floating Composer

private struct LiquidGlassComposerBar: View {
    @Binding var text: String
    var isFocused: FocusState<Bool>.Binding
    let placeholder: String
    let isRunning: Bool
    let isSending: Bool
    let onSend: () -> Void
    let onStop: () -> Void

    private var canSend: Bool {
        !isSending && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        GlassEffectContainer(spacing: 10) {
            HStack(alignment: .bottom, spacing: 10) {
                TextField(placeholder, text: $text, axis: .vertical)
                    .focused(isFocused)
                    .lineLimit(1...5)
                    .font(.body)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 11)
                    .frame(minHeight: 46)
                    .glassEffect(
                        .regular.interactive(),
                        in: RoundedRectangle(cornerRadius: 23, style: .continuous)
                    )

                if isRunning {
                    Button(action: onStop) {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 46, height: 46)
                    }
                    .glassEffect(.regular.tint(.red).interactive(), in: .circle)
                } else {
                    Button(action: onSend) {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundStyle(canSend ? .white : Color(.tertiaryLabel))
                            .frame(width: 46, height: 46)
                    }
                    .disabled(!canSend)
                    .glassEffect(
                        canSend ? .regular.tint(.accentColor).interactive() : .regular,
                        in: .circle
                    )
                }
            }
            .padding(.horizontal, 14)
        }
        .animation(.spring(response: 0.25, dampingFraction: 0.85), value: canSend)
        .animation(.spring(response: 0.25, dampingFraction: 0.85), value: isRunning)
    }
}

// MARK: - Empty Starter

private struct SessionEmptyStarterView: View {
    let agentName: String
    let workspaceName: String
    let onSelectPrompt: (String) -> Void

    private let suggestions = [
        ("查看仓库状态", "帮我检查当前仓库的 git status 和最近提交"),
        ("梳理项目结构", "快速浏览这个项目的目录结构和核心模块，给我一份简要总结"),
        ("运行测试检查", "运行项目测试，并告诉我是否有失败项"),
    ]

    var body: some View {
        VStack(spacing: 20) {
            VStack(spacing: 8) {
                Image(systemName: "sparkles")
                    .font(.system(size: 28))
                    .foregroundStyle(.primary)
                    .frame(width: 58, height: 58)
                    .glassEffect(.regular, in: .circle)

                Text(agentName)
                    .font(.title3.weight(.semibold))

                Text("当前工作区：\(workspaceName)")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            .padding(.top, 36)

            VStack(spacing: 10) {
                ForEach(suggestions, id: \.0) { title, prompt in
                    Button {
                        onSelectPrompt(prompt)
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(title)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(.primary)
                                Text(prompt)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            Image(systemName: "arrow.up.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .frame(maxWidth: .infinity)
    }
}

private struct StreamingIndicatorView: View {
    let agentName: String

    var body: some View {
        HStack(spacing: 8) {
            ProgressView()
                .controlSize(.small)
            Text("\(agentName) 正在思考与执行...")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .padding(.vertical, 4)
    }
}

// MARK: - Editorial Timeline Rows

private struct TimelineRowView: View {
    let item: TimelineItem
    let agentName: String
    let isStreamingLatest: Bool
    var isLatestInteractive: Bool = false
    var onSubmitQuestionAnswer: ((String) -> Void)? = nil

    @State private var isExpanded = false
    @State private var copiedMessage = false

    var body: some View {
        switch item {
        case .userMessage(_, let text, _):
            HStack {
                Spacer(minLength: 52)
                Text(text)
                    .font(.system(size: 16))
                    .lineSpacing(4)
                    .padding(.horizontal, 15)
                    .padding(.vertical, 10)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .foregroundStyle(.primary)
                    .contextMenu {
                        Button {
                            UIPasteboard.general.string = text
                        } label: {
                            Label("复制内容", systemImage: "doc.on.doc")
                        }
                    }
            }

        case .assistantMessage(_, let text, _):
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "sparkles")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(
                            LinearGradient(
                                colors: [.indigo, .purple],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                        )
                    Text(agentName)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Spacer()
                }

                if let parsedQuestions = ParsedQuestionMessage.parse(text) {
                    InteractiveQuestionCardView(
                        parsed: parsedQuestions,
                        isInteractive: isLatestInteractive,
                        onSubmit: { answer in
                            onSubmitQuestionAnswer?(answer)
                        }
                    )
                } else {
                    MarkdownMessageView(text: text)
                        .equatable()
                }

                HStack(spacing: 14) {
                    Button {
                        UIPasteboard.general.string = text
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        copiedMessage = true
                        Task {
                            try? await Task.sleep(for: .seconds(1.5))
                            copiedMessage = false
                        }
                    } label: {
                        Label(copiedMessage ? "已复制" : "复制", systemImage: copiedMessage ? "checkmark" : "doc.on.doc")
                            .font(.caption)
                            .foregroundStyle(copiedMessage ? .green : .secondary)
                    }
                    .buttonStyle(.plain)
                    Spacer()
                }
                .padding(.top, 2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

        case .thought(_, let text):
            VStack(alignment: .leading, spacing: 0) {
                Button {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                        isExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 7) {
                        ZStack {
                            Circle()
                                .fill(
                                    LinearGradient(
                                        colors: [.indigo.opacity(0.18), .purple.opacity(0.18)],
                                        startPoint: .topLeading,
                                        endPoint: .bottomTrailing
                                    )
                                )
                                .frame(width: 22, height: 22)

                            Image(systemName: "brain.fill")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(
                                    LinearGradient(
                                        colors: [.indigo, .purple],
                                        startPoint: .topLeading,
                                        endPoint: .bottomTrailing
                                    )
                                )
                                .symbolEffect(.pulse, isActive: isStreamingLatest)
                        }

                        Text(isStreamingLatest ? "深度思考中..." : "思考过程")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.primary.opacity(0.8))

                        Image(systemName: "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(.tertiary)
                            .rotationEffect(.degrees(isExpanded ? 90 : 0))
                    }
                    .padding(.leading, 6)
                    .padding(.trailing, 12)
                    .padding(.vertical, 5)
                    .background(Color(.secondarySystemBackground), in: Capsule())
                    .overlay(
                        Capsule()
                            .stroke(Color.indigo.opacity(0.16), lineWidth: 0.7)
                    )
                }
                .buttonStyle(.plain)

                if isExpanded {
                    HStack(alignment: .top, spacing: 10) {
                        Capsule()
                            .fill(
                                LinearGradient(
                                    colors: [.indigo.opacity(0.45), .purple.opacity(0.2)],
                                    startPoint: .top,
                                    endPoint: .bottom
                                )
                            )
                            .frame(width: 2)

                        Text(text.trimmingCharacters(in: .whitespacesAndNewlines))
                            .font(.system(size: 13.5))
                            .lineSpacing(4.5)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.leading, 14)
                    .padding(.top, 10)
                    .padding(.bottom, 2)
                    .transition(.opacity.combined(with: .move(edge: .top)))
                }
            }

        case .toolGroup(_, let tools):
            CompactToolGroupView(tools: tools)

        case .approvalRecord(_, let title, let status, let command):
            let tint: Color = status == .approved ? .green : (status == .rejected ? .red : .orange)
            let statusText: String = {
                switch status {
                case .approved: return "已批准"
                case .rejected: return "已拒绝"
                case .pending: return "等待审批"
                case .cancelled: return "已取消"
                case .expired: return "已过期"
                }
            }()

            HStack(spacing: 10) {
                Image(systemName: status == .approved ? "checkmark.shield.fill" : (status == .rejected ? "xmark.shield.fill" : "exclamationmark.shield.fill"))
                    .font(.subheadline)
                    .foregroundStyle(tint)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.caption.weight(.medium))
                    if let command {
                        Text(command)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer()
                Text(statusText)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(tint)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))

        case .errorBanner(_, let message):
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(.red)
                Text(message)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
    }
}

// MARK: - Compact Tool Calls Pill & Expandable Drawer

private struct CompactToolGroupView: View {
    let tools: [ToolCallEntry]
    @State private var isExpanded = false
    @State private var expandedToolIds: Set<String> = []

    private var runningTool: ToolCallEntry? {
        tools.last(where: { $0.status == "running" })
    }

    private var hasFailure: Bool {
        tools.contains(where: { $0.status == "failed" })
    }

    private var summaryLabel: String {
        if let active = runningTool {
            return tools.count > 1
                ? "正在调用 (\(tools.count)) · \(active.compactTitle)"
                : active.compactTitle
        }
        if tools.count == 1, let only = tools.first {
            return only.compactTitle
        }
        return "已调用 \(tools.count) 个工具"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 7) {
                    if runningTool != nil {
                        ProgressView()
                            .controlSize(.mini)
                            .frame(width: 20, height: 20)
                    } else {
                        Image(systemName: hasFailure ? "xmark.circle.fill" : (tools.count == 1 ? (tools.first?.iconName ?? "checkmark.circle.fill") : "checkmark.circle.fill"))
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(hasFailure ? .red : .green)
                            .frame(width: 20, height: 20)
                    }

                    Text(summaryLabel)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                }
                .padding(.leading, 8)
                .padding(.trailing, 12)
                .padding(.vertical, 6)
                .background(Color(.secondarySystemBackground), in: Capsule())
            }
            .buttonStyle(.plain)

            if isExpanded {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(tools) { tool in
                        CompactToolItemRow(
                            tool: tool,
                            isDetailOpen: expandedToolIds.contains(tool.id),
                            onToggle: {
                                withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                                    if expandedToolIds.contains(tool.id) {
                                        expandedToolIds.remove(tool.id)
                                    } else {
                                        expandedToolIds.insert(tool.id)
                                    }
                                }
                            }
                        )
                    }
                }
                .padding(.leading, 12)
                .padding(.top, 8)
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
    }
}

private struct CompactToolItemRow: View {
    let tool: ToolCallEntry
    let isDetailOpen: Bool
    let onToggle: () -> Void

    private var hasDetails: Bool {
        (tool.command != nil && !tool.command!.isEmpty)
            || (tool.filePath != nil && !tool.filePath!.isEmpty)
            || (tool.output != nil && !tool.output!.isEmpty)
            || tool.name.count > 40
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                if hasDetails { onToggle() }
            } label: {
                HStack(spacing: 8) {
                    if tool.status == "running" {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: tool.status == "failed" ? "xmark.circle.fill" : "checkmark.circle.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(tool.status == "failed" ? .red : .green)
                    }

                    Image(systemName: tool.iconName)
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)

                    Text(tool.compactTitle)
                        .font(.caption.monospaced())
                        .foregroundStyle(.primary.opacity(0.85))
                        .lineLimit(1)
                        .truncationMode(.tail)

                    Spacer(minLength: 4)

                    if hasDetails {
                        Image(systemName: isDetailOpen ? "chevron.up" : "chevron.down")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.tertiary)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(Color(.secondarySystemBackground).opacity(0.75), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            .buttonStyle(.plain)

            if isDetailOpen {
                VStack(alignment: .leading, spacing: 6) {
                    if let cmd = tool.command, !cmd.isEmpty {
                        Text("$ \(cmd)")
                            .font(.system(size: 11.5, design: .monospaced))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    } else if tool.name.count > 40 {
                        Text(tool.name)
                            .font(.system(size: 11.5, design: .monospaced))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    if let fp = tool.filePath, !fp.isEmpty {
                        Text(fp)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    if let out = tool.output, !out.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            Text(out)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .padding(8)
                        .background(Color(.systemBackground), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                }
                .padding(10)
                .background(Color(.secondarySystemBackground).opacity(0.55), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
        }
    }
}
