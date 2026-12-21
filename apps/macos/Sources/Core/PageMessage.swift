import Foundation

/// What a page of the web client may ask of the app. Every message has
/// fixed fields; none carries a command to run.
nonisolated enum PageMessage: Equatable, Sendable {
    case desktopReady
    /// `draft`: what was typed but not sent, as the page packed it.
    case openWindow(SingleView, title: String, width: Double?, height: Double?, draft: String?)
    case openChat(agent: String, session: String)
    case sessionChanged(agent: String, session: String)
    case openBrowser(id: String, title: String)
    /// A tmux session, on a resource when `target` is there, or a shell.
    case openTerminal(tmux: String?, target: String?)
    /// A display preference was stored, or removed (nil).
    case preference(key: String, value: String?)

    init?(_ body: Any) {
        guard let body = body as? [String: Any], let type = body["type"] as? String else { return nil }
        func text(_ name: String, max: Int = 4096) -> String? {
            guard let value = body[name] as? String, !value.isEmpty, value.utf8.count <= max else { return nil }
            return value
        }
        switch type {
        case "desktopReady":
            self = .desktopReady
        case "openWindow":
            guard let raw = body["view"] as? [String: Any], let view = SingleView(message: raw) else { return nil }
            self = .openWindow(view, title: text("title", max: 400) ?? "somora", width: body["width"] as? Double, height: body["height"] as? Double, draft: text("draft", max: 1_000_000))
        case "openChat", "sessionChanged":
            guard let agent = text("agent", max: 200), let session = text("session", max: 400) else { return nil }
            self = type == "openChat" ? .openChat(agent: agent, session: session) : .sessionChanged(agent: agent, session: session)
        case "openBrowser":
            guard let id = text("id", max: 400) else { return nil }
            self = .openBrowser(id: id, title: text("title", max: 400) ?? id)
        case "openTerminal":
            // Named but unusable must not turn into a plain shell.
            if body["tmux"] != nil, text("tmux", max: 400) == nil { return nil }
            if body["target"] != nil, text("target", max: 400) == nil { return nil }
            self = .openTerminal(tmux: text("tmux", max: 400), target: text("target", max: 400))
        case "preference":
            guard let key = text("key", max: 400), DisplayPreferences.isShared(key) else { return nil }
            if body["value"] is String, text("value", max: 200_000) == nil { return nil }
            self = .preference(key: key, value: body["value"] as? String)
        default:
            return nil
        }
    }
}

/// Which of the web client's stored settings every window should share:
/// theme, text sizes, what a chat shows. Layouts belong to the desktop.
nonisolated enum DisplayPreferences {
    static func isShared(_ key: String) -> Bool {
        key == "somora-chat-zoom" || key.hasPrefix("somora.")
    }
}
