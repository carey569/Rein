import SwiftUI

@main
struct ReinApp: App {
    @State private var store = ReinStore()
    @State private var selectedTab = 0
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            Group {
                if store.isPaired {
                    TabView(selection: $selectedTab) {
                        Tab("控制台", systemImage: "terminal", value: 0) {
                            SessionsListView(selectedTab: $selectedTab)
                        }

                        Tab("待审批", systemImage: "checkmark.shield", value: 1) {
                            ApprovalsView()
                        }
                        .badge(store.pendingApprovals.count)

                        Tab("设置", systemImage: "gearshape", value: 2) {
                            SettingsView()
                        }
                    }
                    .tabBarMinimizeBehavior(.onScrollDown)
                } else {
                    PairingView()
                }
            }
            .environment(store)
            .onAppear {
                store.start()
            }
            .onChange(of: scenePhase) { _, newPhase in
                if newPhase == .active {
                    store.handleSceneActive()
                }
            }
            .onOpenURL { url in
                store.handleDeepLink(url)
            }
        }
    }
}
