import Foundation

/// How the terminal helper learns what to open and with which key. The
/// app hands it out once per ticket over a socket only this user can
/// reach; the key is never in a file or a command line.
nonisolated struct TerminalAccess: Codable, Equatable, Sendable {
    var server: URL
    var key: String?
    var tmux: String?
    var target: String?
    /// It is on this Mac: no way over the server is needed.
    var isHere: Bool?

    /// The WebSocket of the terminal.
    var attachURL: URL {
        var parts = URLComponents(url: server.appending(path: tmux == nil ? "terminal/attach" : "tmux/attach"), resolvingAgainstBaseURL: false)!
        parts.scheme = server.scheme?.lowercased() == "https" ? "wss" : "ws"
        if let tmux {
            // The session gets larger with the window (docs/api.md in somora).
            parts.queryItems = [.init(name: "session", value: tmux)] + (target.map { [.init(name: "target", value: $0)] } ?? []) + [.init(name: "grow", value: "1")]
        } else if let target {
            parts.queryItems = [.init(name: "target", value: target)]
        }
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return parts.url!
    }

    var title: String {
        guard let tmux else { return target.map { "shell on \($0) · somora" } ?? "shell · somora" }
        return target.map { "\(tmux) on \($0) · somora" } ?? "\(tmux) · somora"
    }
}

nonisolated struct TicketBook {
    private var open: [String: (access: TerminalAccess, until: Date)] = [:]

    mutating func issue(_ access: TerminalAccess, now: Date = .now) -> String {
        open = open.filter { $0.value.until > now }
        let ticket = UUID().uuidString
        open[ticket] = (access, now.addingTimeInterval(60))
        return ticket
    }

    /// Works once.
    mutating func redeem(_ ticket: String, now: Date = .now) -> TerminalAccess? {
        guard let entry = open.removeValue(forKey: ticket), entry.until > now else { return nil }
        return entry.access
    }
}

/// What the server closes a terminal with (docs/api.md in somora).
nonisolated enum TerminalEnd {
    /// The reason to stop, or nil to connect again.
    static func final(closeCode: Int, reason: String) -> String? {
        switch closeCode {
        case 1000: ""
        case 1008: reason.isEmpty ? "This session does not exist." : reason
        case 1011: reason.isEmpty ? "The terminal could not start." : reason
        default: nil
        }
    }

    static func retryDelay(attempt: Int) -> TimeInterval { min(15, pow(2, Double(min(attempt, 5)) - 1)) }
}
