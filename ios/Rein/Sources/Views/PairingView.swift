import SwiftUI

struct PairingView: View {
    @Environment(ReinStore.self) private var store

    @State private var lanUrl = ""
    @State private var remoteUrl = ""
    @State private var pairingCode = ""
    @State private var showScanner = false
    @State private var isPairing = false
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Label("连接你的 Mac", systemImage: "laptopcomputer.and.iphone")
                            .font(.title2.bold())
                        Text("在 Mac 终端运行 `rein start` 后，扫描二维码或在下方选择局域网发现的 Mac。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 6)

                    Button {
                        showScanner = true
                    } label: {
                        Label("扫描 Mac 终端二维码", systemImage: "qrcode.viewfinder")
                            .font(.headline)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 6)
                    }
                    .buttonStyle(.glassProminent)
                }

                Section("局域网自动发现 (Bonjour)") {
                    if store.bonjour.discoveredMacs.isEmpty {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("正在扫描同一 Wi-Fi 下的 Rein Host...")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                    } else {
                        ForEach(store.bonjour.discoveredMacs) { mac in
                            Button {
                                lanUrl = mac.urlString
                            } label: {
                                HStack {
                                    Image(systemName: "desktopcomputer")
                                        .foregroundStyle(.blue)
                                    VStack(alignment: .leading) {
                                        Text(mac.name)
                                            .font(.body.weight(.medium))
                                            .foregroundStyle(.primary)
                                        Text(mac.urlString)
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    if lanUrl == mac.urlString {
                                        Image(systemName: "checkmark.circle.fill")
                                            .foregroundStyle(.green)
                                    }
                                }
                            }
                        }
                    }
                }

                Section("连接信息与配对码") {
                    TextField("局域网地址 (如 http://192.168.1.10:7420)", text: $lanUrl)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)

                    TextField("Cloudflare Tunnel 地址 (可选, https://...)", text: $remoteUrl)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)

                    TextField("6 位配对码", text: $pairingCode)
                        .keyboardType(.numberPad)
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .foregroundStyle(.red)
                            .font(.subheadline)
                    }
                }

                Section {
                    Button {
                        Task { await submitPair() }
                    } label: {
                        if isPairing {
                            HStack {
                                ProgressView()
                                Text("正在配对...")
                            }
                            .frame(maxWidth: .infinity)
                        } else {
                            Text("完成配对")
                                .font(.headline)
                                .frame(maxWidth: .infinity)
                        }
                    }
                    .disabled(isPairing || pairingCode.trimmingCharacters(in: .whitespaces).isEmpty || (lanUrl.isEmpty && remoteUrl.isEmpty))
                }
            }
            .navigationTitle("Rein 配对")
            .sheet(isPresented: $showScanner) {
                QRScannerView { raw in
                    applyPairingURI(raw)
                }
            }
            .onChange(of: store.pendingPairingURI?.code) { _, _ in
                if let parsed = store.pendingPairingURI {
                    lanUrl = parsed.lanUrl ?? lanUrl
                    remoteUrl = parsed.remoteUrl ?? remoteUrl
                    pairingCode = parsed.code
                    Task { await submitPair() }
                }
            }
        }
    }

    private func applyPairingURI(_ raw: String) {
        if let parsed = ParsedPairingURI.parse(raw) {
            lanUrl = parsed.lanUrl ?? ""
            remoteUrl = parsed.remoteUrl ?? ""
            pairingCode = parsed.code
            Task { await submitPair() }
        } else {
            errorMessage = "无法识别的二维码内容，请确认扫描的是 Rein Host 输出的配对码"
        }
    }

    private func submitPair() async {
        isPairing = true
        errorMessage = nil
        do {
            try await store.pair(
                lanUrl: lanUrl.isEmpty ? nil : lanUrl,
                remoteUrl: remoteUrl.isEmpty ? nil : remoteUrl,
                code: pairingCode
            )
        } catch {
            errorMessage = error.localizedDescription
        }
        isPairing = false
    }
}
