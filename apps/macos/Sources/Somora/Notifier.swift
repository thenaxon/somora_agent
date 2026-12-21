import AppKit
import OSLog
import UserNotifications

nonisolated let log = Logger(subsystem: "ai.somora.mac", category: "app")

/// Notices about replies, questions and the inbox.
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    enum Target {
        case chat(SessionRef)
        case card(project: String, id: String)
        case link(URL)
        case desktop
    }

    var onOpen: (Target) -> Void = { _ in }
    /// The server connected now. A notice of another one leads nowhere.
    var server: URL? { didSet { if let oldValue, oldValue != server { center.removeAllDeliveredNotifications() } } }
    private let center = UNUserNotificationCenter.current()

    func start() {
        center.delegate = self
        Task {
            do {
                if try await !center.requestAuthorization(options: [.alert, .sound]) { log.notice("notifications are switched off for somora") }
            } catch { log.error("no notifications: \(error.localizedDescription, privacy: .public)") }
        }
    }

    private func post(id: String, title: String, text: String, sound: Bool, info: [String: String]) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = text
        content.userInfo = info.merging(["server": server?.absoluteString ?? ""]) { $1 }
        content.threadIdentifier = info["agent"] ?? "inbox"
        if sound { content.sound = .default }
        // The same id replaces the notice before it.
        center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil)) { error in
            if let error { log.error("notice not shown: \(error.localizedDescription, privacy: .public)") }
        }
    }

    private func info(_ ref: SessionRef) -> [String: String] { ["agent": ref.agent, "session": ref.session] }
    private func name(_ ref: SessionRef) -> String { ref.session == "main" ? ref.agent : "\(ref.agent) · \(Session.name(ref.session))" }

    func reply(_ ref: SessionRef, text: String) { post(id: "reply:\(ref.agent)/\(ref.session)", title: name(ref), text: text, sound: false, info: info(ref)) }

    func question(_ ref: SessionRef, text: String) { post(id: "question:\(ref.agent)/\(ref.session)", title: "\(name(ref)) asks", text: ReplyNotice.plain(text), sound: true, info: info(ref)) }

    func inbox(_ entry: InboxEntry) {
        var info: [String: String] = [:]
        if let card = entry.card { info = ["project": card.project, "card": card.id] } else if let url = entry.url, url.hasPrefix("https://") { info = ["url": url] }
        post(id: "inbox:\(entry.key)", title: entry.title, text: entry.text, sound: false, info: info)
    }

    func clearReply(_ ref: SessionRef) { center.removeDeliveredNotifications(withIdentifiers: ["reply:\(ref.agent)/\(ref.session)"]) }
    func clearQuestion(_ ref: SessionRef) { center.removeDeliveredNotifications(withIdentifiers: ["question:\(ref.agent)/\(ref.session)"]) }

    /// The app decides before posting whether the chat is in front, so a
    /// notice shows even while another window of somora is.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo as? [String: String] ?? [:]
        await MainActor.run {
            // Right after the start no server may be connected yet.
            let current = server ?? Preferences.server
            guard info["server"] == current?.absoluteString else { return onOpen(.desktop) }
            if let agent = info["agent"], let session = info["session"] { onOpen(.chat(SessionRef(agent: agent, session: session))) }
            else if let project = info["project"], let card = info["card"] { onOpen(.card(project: project, id: card)) }
            else if let url = info["url"].flatMap({ URL(string: $0) }) { onOpen(.link(url)) }
            else { onOpen(.desktop) }
        }
    }
}
