import Foundation

/// Cuts a server-sent event stream into events.
nonisolated struct EventStreamParser {
    struct Event: Equatable { var name: String; var data: String }

    private var line: [UInt8] = []
    private var name = ""
    private var data: [String] = []

    /// One byte in, an event out when it completed one.
    mutating func feed(_ byte: UInt8) -> Event? {
        guard byte == UInt8(ascii: "\n") else {
            line.append(byte)
            return nil
        }
        if line.last == UInt8(ascii: "\r") { line.removeLast() }
        let text = String(decoding: line, as: UTF8.self)
        line.removeAll(keepingCapacity: true)
        if text.isEmpty {
            defer { name = ""; data = [] }
            return data.isEmpty ? nil : Event(name: name.isEmpty ? "message" : name, data: data.joined(separator: "\n"))
        }
        let parts = text.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        var value = parts.count > 1 ? String(parts[1]) : ""
        if value.hasPrefix(" ") { value.removeFirst() }
        switch parts[0] {
        case "event": name = value
        case "data": data.append(value)
        default: break
        }
        return nil
    }
}

/// `/activity/stream`, as far as the app uses it.
nonisolated enum ActivityEvent: Equatable, Sendable {
    case connected
    case heartbeat
    case streaming(SessionRef, isStart: Bool)
    case turn(SessionRef, unreadAt: String)
    case seen(SessionRef, seenAt: String)
    case questionOpen(SessionRef, id: String, text: String)
    case questionClosed(SessionRef, id: String?)
    case card

    init?(_ event: EventStreamParser.Event) {
        struct Payload: Decodable {
            var agent: String?, session: String?, phase: String?, unreadAt: String?, seenAt: String?, questionId: String?, question: String?
        }
        switch event.name {
        case "status": self = .connected; return
        case "heartbeat": self = .heartbeat; return
        case "card": self = .card; return
        default: break
        }
        guard let p = try? JSONDecoder().decode(Payload.self, from: Data(event.data.utf8)),
              let agent = p.agent, let session = p.session else { return nil }
        let ref = SessionRef(agent: agent, session: session)
        switch (event.name, p.phase) {
        case ("streaming", "start"): self = .streaming(ref, isStart: true)
        case ("streaming", "end"): self = .streaming(ref, isStart: false)
        case ("turn", _): guard let at = p.unreadAt else { return nil }; self = .turn(ref, unreadAt: at)
        case ("seen", _): guard let at = p.seenAt else { return nil }; self = .seen(ref, seenAt: at)
        case ("question", "open"): guard let id = p.questionId, let q = p.question else { return nil }; self = .questionOpen(ref, id: id, text: q)
        case ("question", "closed"): self = .questionClosed(ref, id: p.questionId)
        default: return nil
        }
    }
}

nonisolated struct SessionRef: Hashable, Codable, Sendable {
    var agent: String
    var session: String
}
