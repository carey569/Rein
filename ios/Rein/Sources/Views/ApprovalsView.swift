import SwiftUI

struct ApprovalsView: View {
    @Environment(ReinStore.self) private var store
    @State private var busyApprovalIds: Set<String> = []
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            Group {
                if store.pendingApprovals.isEmpty {
                    ContentUnavailableView(
                        "暂无待审批操作",
                        systemImage: "checkmark.shield",
                        description: Text("当 Mac 上的 Agent 需要执行危险命令或修改关键文件时，会实时推送到这里等待你拍板。")
                    )
                } else {
                    ScrollView {
                        LazyVStack(spacing: 14) {
                            if let errorMessage {
                                Text(errorMessage)
                                    .font(.footnote)
                                    .foregroundStyle(.red)
                                    .padding(.horizontal)
                            }
                            ForEach(store.pendingApprovals) { approval in
                                ApprovalCardView(
                                    approval: approval,
                                    isBusy: busyApprovalIds.contains(approval.id),
                                    onDecide: { optionId in
                                        Task { await submitDecision(approval.id, optionId: optionId) }
                                    }
                                )
                            }
                        }
                        .padding()
                    }
                    .scrollEdgeEffectStyle(.soft, for: .all)
                }
            }
            .navigationTitle("审批中心")
            .refreshable {
                await store.refreshHostAndState()
            }
        }
    }

    private func submitDecision(_ approvalId: String, optionId: String) async {
        busyApprovalIds.insert(approvalId)
        errorMessage = nil
        do {
            try await store.decideApproval(approvalId: approvalId, optionId: optionId)
        } catch {
            errorMessage = error.localizedDescription
        }
        busyApprovalIds.remove(approvalId)
    }
}

struct ApprovalCardView: View {
    let approval: ApprovalRequest
    let isBusy: Bool
    var useGlassSurface: Bool = false
    let onDecide: (String) -> Void

    var body: some View {
        let card = VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label(approval.kind.displayText, systemImage: approval.kind == .command ? "terminal.fill" : "doc.badge.gearshape")
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(.orange.opacity(0.18), in: Capsule())
                    .foregroundStyle(.orange)

                Spacer()

                Text("\(approval.agentName) · \(approval.workspaceName)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Text(approval.title)
                .font(.headline)

            if !approval.summary.isEmpty && approval.summary != approval.title {
                Text(approval.summary)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }

            if let cmd = approval.command, !cmd.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text("$ \(cmd)")
                        .font(.system(.footnote, design: .monospaced))
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if let path = approval.filePath, !path.isEmpty {
                Label(path, systemImage: "doc.text")
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
            }

            HStack(spacing: 10) {
                ForEach(approval.options) { option in
                    Button {
                        onDecide(option.id)
                    } label: {
                        Text(option.label)
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 6)
                    }
                    .buttonStyle(.glassProminent)
                    .tint(option.kind.isAllow ? (option.kind == .allowAlways ? .blue : .green) : .red)
                    .disabled(isBusy)
                }
            }
        }
        .padding(16)

        if useGlassSurface {
            card
                .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        } else {
            card
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        }
    }
}
