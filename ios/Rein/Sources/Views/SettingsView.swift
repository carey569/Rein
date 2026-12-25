import SwiftUI

struct SettingsView: View {
    @Environment(ReinStore.self) private var store

    @State private var lanInput = ""
    @State private var remoteInput = ""
    @State private var newWorkspacePath = ""
    @State private var newWorkspaceName = ""
    @State private var showAddWorkspace = false
    @State private var showUnpairAlert = false
    @State private var statusMsg: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("已连接 Mac") {
                    LabeledContent("主机名", value: store.hostConfig?.hostName ?? "-")
                    LabeledContent("当前通道", value: store.transport.label)
                    if let active = store.activeBaseUrl {
                        LabeledContent("活动地址", value: active)
                    }
                }

                Section("双链路地址（局域网优先，远程自动回退）") {
                    TextField("局域网地址 (http://192.168.x.x:7420)", text: $lanInput)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("Cloudflare Tunnel (https://...)", text: $remoteInput)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button("保存并重新连接") {
                        store.updateEndpoints(lanUrl: lanInput, remoteUrl: remoteInput)
                        statusMsg = "已触发重新连接"
                    }
                }

                Section("Mac 上已检测的 Agent") {
                    ForEach(store.agents) { agent in
                        HStack {
                            Image(systemName: agent.available ? "checkmark.circle.fill" : "circle.dashed")
                                .foregroundStyle(agent.available ? .green : .secondary)
                            VStack(alignment: .leading) {
                                Text(agent.displayName)
                                Text(agent.command)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            Text(agent.protocol.rawValue)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                Section {
                    ForEach(store.workspaces) { ws in
                        VStack(alignment: .leading, spacing: 2) {
                            HStack {
                                Text(ws.name).font(.body.weight(.medium))
                                if let branch = ws.gitBranch {
                                    Text(branch)
                                        .font(.caption2)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(.blue.opacity(0.12), in: Capsule())
                                }
                            }
                            Text(ws.path)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    Button {
                        showAddWorkspace = true
                    } label: {
                        Label("添加 Mac 项目目录", systemImage: "folder.badge.plus")
                    }
                } header: {
                    Text("已授权项目目录")
                }

                if let statusMsg {
                    Section {
                        Text(statusMsg)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }

                Section {
                    Button("解除与当前 Mac 的配对", role: .destructive) {
                        showUnpairAlert = true
                    }
                }
            }
            .navigationTitle("设备与设置")
            .onAppear {
                lanInput = store.hostConfig?.lanUrl ?? ""
                remoteInput = store.hostConfig?.remoteUrl ?? ""
            }
            .alert("确定解除配对？", isPresented: $showUnpairAlert) {
                Button("取消", role: .cancel) {}
                Button("解除配对", role: .destructive) {
                    store.unpair()
                }
            } message: {
                Text("将清除本机 Keychain 中的访问凭证，你可以随时重新扫码配对。")
            }
            .alert("添加 Mac 项目目录", isPresented: $showAddWorkspace) {
                TextField("Mac 绝对路径 (如 /Users/you/code/app)", text: $newWorkspacePath)
                TextField("显示名称 (可选)", text: $newWorkspaceName)
                Button("取消", role: .cancel) {}
                Button("添加") {
                    Task {
                        do {
                            try await store.addWorkspace(
                                path: newWorkspacePath,
                                name: newWorkspaceName.isEmpty ? nil : newWorkspaceName
                            )
                            newWorkspacePath = ""
                            newWorkspaceName = ""
                            statusMsg = "已添加目录"
                        } catch {
                            statusMsg = "添加失败: \(error.localizedDescription)"
                        }
                    }
                }
            }
        }
    }
}
