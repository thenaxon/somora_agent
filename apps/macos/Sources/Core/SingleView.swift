import Foundation

/// What a window of its own shows. The web client has the same
/// (web/src/lib/mac-app.ts in somora).
nonisolated enum SingleView: Codable, Hashable, Sendable {
    case chat(agent: String, session: String)
    case file(path: String)
    /// One of the desktop's windows, by its name ("sessions", "media",
    /// "projects"). The page decides which it has; a new one needs no
    /// new app.
    case panel(name: String)

    /// From a page's message.
    init?(message: [String: Any]) {
        switch message["view"] as? String {
        case "chat":
            guard let agent = message["agent"] as? String, !agent.isEmpty,
                  let session = message["session"] as? String, !session.isEmpty else { return nil }
            self = .chat(agent: agent, session: session)
        case "file":
            guard let path = message["path"] as? String, !path.isEmpty else { return nil }
            self = .file(path: path)
        case "panel":
            guard let name = message["panel"] as? String, name.wholeMatch(of: /[a-z][a-z-]{0,39}/) != nil else { return nil }
            self = .panel(name: name)
        default: return nil
        }
    }

    /// From an address of the web client, or nil for the desktop.
    init?(url: URL) {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        var message: [String: Any] = [:]
        for item in items { message[item.name] = item.value }
        if message["view"] as? String == "chat", message["session"] == nil { message["session"] = "main" }
        self.init(message: message)
    }

    func url(on server: URL) -> URL {
        var parts = URLComponents(url: server.appending(path: "web/"), resolvingAgainstBaseURL: false)!
        switch self {
        case .chat(let agent, let session):
            parts.queryItems = [.init(name: "view", value: "chat"), .init(name: "agent", value: agent), .init(name: "session", value: session)]
        case .file(let path):
            parts.queryItems = [.init(name: "view", value: "file"), .init(name: "path", value: path)]
        case .panel(let name):
            parts.queryItems = [.init(name: "view", value: "panel"), .init(name: "panel", value: name)]
        }
        // A page reads "+" in a query as a space.
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return parts.url!
    }

    /// The same content, with a session under either of its spellings.
    func isSame(as other: SingleView) -> Bool {
        switch (self, other) {
        case (.chat(let a, let s), .chat(let b, let t)): a == b && Session.isSame(s, t)
        case (.file(let a), .file(let b)): a == b
        case (.panel(let a), .panel(let b)): a == b
        default: false
        }
    }
}

nonisolated enum Session {
    /// A session has a full id (`20260923-130655_plan`) and a name (`plan`).
    /// Only the time may differ: names hold underscores too.
    static func isSame(_ a: String, _ b: String) -> Bool {
        a == b || name(a) == b || name(b) == a
    }

    /// The name, without the time it was made.
    static func name(_ id: String) -> String {
        id.replacing(/^(?:\d{8}-\d{6}_)+/, with: "")
    }
}
