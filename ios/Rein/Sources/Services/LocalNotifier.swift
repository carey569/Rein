import Foundation
import UserNotifications

enum LocalNotifier {
    static func requestAuthorization() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) { _, _ in }
    }

    static func notifyApproval(_ approval: ApprovalRequest) {
        let content = UNMutableNotificationContent()
        content.title = "需要审批 · \(approval.agentName)"
        content.subtitle = approval.workspaceName
        content.body = approval.command ?? approval.title
        content.sound = .default
        content.interruptionLevel = .timeSensitive
        content.userInfo = ["sessionId": approval.sessionId]

        let req = UNNotificationRequest(
            identifier: "rein.approval.\(approval.id)",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(req)
    }

    static func notifySessionCompleted(_ session: SessionSummary) {
        let content = UNMutableNotificationContent()
        content.title = "任务完成 · \(session.agentName)"
        content.subtitle = session.workspaceName
        content.body = session.lastMessagePreview ?? session.title
        content.sound = .default
        content.userInfo = ["sessionId": session.id]

        let req = UNNotificationRequest(
            identifier: "rein.done.\(session.id).\(session.lastSeq)",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(req)
    }
}
