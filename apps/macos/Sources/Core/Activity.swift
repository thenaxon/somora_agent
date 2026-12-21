import Foundation

/// What the sessions are doing, kept current by the event stream.
nonisolated struct Activity: Equatable, Sendable {
    struct Marks: Equatable, Sendable {
        var unreadAt: String?
        var seenAt: String?
        var isUnread: Bool {
            guard let unreadAt else { return false }
            return seenAt.map { unreadAt > $0 } ?? true  // ISO times compare as text
        }
    }

    private(set) var working: Set<SessionRef> = []
    private(set) var asking: Set<SessionRef> = []
    private(set) var marks: [SessionRef: Marks] = [:]
    /// Sessions heard of since the list was asked for: it may not have them yet.
    private var heard: Set<SessionRef> = []

    var unread: Set<SessionRef> { Set(marks.filter { $0.value.isUnread }.keys) }

    mutating func apply(_ event: ActivityEvent) {
        switch event {
        case .connected:
            // The server repeats who is working after every connect. A
            // question may have been answered while the link was down.
            working = []
            asking = []
        case .streaming(let ref, let isStart):
            if isStart { working.insert(ref) } else { working.remove(ref) }
        case .turn(let ref, let at):
            heard.insert(ref)
            marks[ref, default: Marks()].unreadAt = later(marks[ref]?.unreadAt, at)
        case .seen(let ref, let at): marks[ref, default: Marks()].seenAt = later(marks[ref]?.seenAt, at)
        case .questionOpen(let ref, _, _): asking.insert(ref)
        case .questionClosed(let ref, _): asking.remove(ref)
        case .heartbeat, .card: break
        }
    }

    /// Call before asking the server for the list that `merge` takes.
    mutating func listIsAskedFor() { heard = [] }

    /// The full list. Events that came in meanwhile are newer and win; a
    /// session it does not have is gone.
    mutating func merge(_ listed: [SessionRef: Marks]) {
        for (ref, mark) in listed {
            marks[ref] = Marks(unreadAt: later(marks[ref]?.unreadAt, mark.unreadAt), seenAt: later(marks[ref]?.seenAt, mark.seenAt))
        }
        marks = marks.filter { listed[$0.key] != nil || heard.contains($0.key) }
    }

    private func later(_ a: String?, _ b: String?) -> String? {
        guard let a else { return b }
        guard let b else { return a }
        return max(a, b)
    }

    /// The session to open for an agent: one that asks, then one with
    /// something unread, then one at work, else its main conversation.
    func sessionToOpen(for agent: String) -> String {
        func first(_ set: Set<SessionRef>) -> String? { set.filter { $0.agent == agent }.map(\.session).sorted().last }
        return first(asking) ?? first(unread) ?? first(working) ?? "main"
    }
}

/// A row of `/chat/history`, as far as a notice needs it.
nonisolated struct HistoryEvent: Decodable, Sendable {
    var kind: String
    var text: String?
    var from_agent: String?
}

nonisolated enum ReplyNotice {
    /// The reply to tell the person about, or nil: nothing said yet, or
    /// the reply went to another agent that had written.
    static func text(in events: [HistoryEvent]) -> String? {
        guard let reply = events.lastIndex(where: { $0.kind == "assistant_message" || $0.kind == "user_message" }),
              events[reply].kind == "assistant_message" else { return nil }
        if let asked = events[..<reply].last(where: { $0.kind == "user_message" }), asked.from_agent != nil { return nil }
        let text = plain(events[reply].text ?? "")
        return text.isEmpty ? nil : text
    }

    /// Markdown as one short line of text.
    static func plain(_ markdown: String) -> String {
        var text = markdown
            .replacing(/```[\s\S]*?(```|$)/, with: " … ")
            .replacing(/!?\[([^\]]*)\]\([^)]*\)/) { String($0.output.1) }
            .replacing(/(?m)^\s*(?:#{1,6}|[-*+>]|\d+\.)\s+/, with: "")
            .replacing(/\*\*|__|`/, with: "")
            .replacing(/\s+/, with: " ")
            .trimmingCharacters(in: .whitespaces)
        if text.count > 240 { text = text.prefix(239).trimmingCharacters(in: .whitespaces) + "…" }
        return text
    }
}

/// An entry of somora's inbox.
nonisolated struct InboxEntry: Decodable, Sendable, Equatable {
    var key: String
    var title: String
    var text: String
    var url: String?
    var firstSeen: Double
    var readAt: Double?
    var resolvedAt: Double?
    var muted: String?

    var wantsAttention: Bool { readAt == nil && resolvedAt == nil && muted == nil }

    /// `somora:card/<project>/<id>` opens on its board.
    var card: (project: String, id: String)? {
        guard let url, url.hasPrefix("somora:card/") else { return nil }
        let parts = url.dropFirst("somora:card/".count).split(separator: "/").map { $0.removingPercentEncoding ?? String($0) }
        return parts.count == 2 ? (parts[0], parts[1]) : nil
    }
}

/// Remembers which inbox entries were announced.
nonisolated struct InboxAnnouncer {
    private var known: [String: Double]?

    /// The entries to announce now. The first list is what was there
    /// before the app looked, so it announces nothing.
    mutating func news(in entries: [InboxEntry]) -> [InboxEntry] {
        defer { known = Dictionary(entries.map { ($0.key, $0.firstSeen) }, uniquingKeysWith: { $1 }) }
        guard let known else { return [] }
        return entries.filter { $0.wantsAttention && known[$0.key] != $0.firstSeen }
    }
}
