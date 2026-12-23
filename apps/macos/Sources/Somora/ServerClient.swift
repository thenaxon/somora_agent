import Foundation

struct AgentInfo: Decodable, Equatable {
    var name: String
    var icon: String?
}

/// Talks to one somora server with its login key.
final class ServerClient {
    enum Failure: LocalizedError {
        case wrongKey
        case tooManyTries
        case notSomora
        case status(Int, String)

        var errorDescription: String? {
            switch self {
            case .wrongKey: "The server does not accept this key. On the server, somora key shows it."
            case .tooManyTries: "Too many wrong keys from this Mac. The server asks to wait a minute."
            case .notSomora: "There is no somora at this address."
            case .status(let code, let text): text.isEmpty ? "The server answered with status \(code)." : text
            }
        }
    }

    let url: URL
    let key: String?
    private let session: URLSession

    init(url: URL, key: String?) {
        self.url = url
        self.key = key
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.timeoutIntervalForRequest = 20
        session = URLSession(configuration: configuration)
    }

    deinit { session.invalidateAndCancel() }

    private func request(_ path: String, query: [URLQueryItem] = [], method: String = "GET", body: [String: String]? = nil) throws -> URLRequest {
        var parts = URLComponents(url: url.appending(path: path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { parts.queryItems = query }
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        var request = URLRequest(url: parts.url!)
        request.httpMethod = method
        if let key { request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        return request
    }

    private func check(_ response: URLResponse, _ data: Data) throws {
        guard let code = (response as? HTTPURLResponse)?.statusCode else { throw Failure.notSomora }
        switch code {
        case 200..<300: return
        case 401: throw Failure.wrongKey
        case 429: throw Failure.tooManyTries
        default:
            struct Refusal: Decodable { var error: String? }
            throw Failure.status(code, (try? JSONDecoder().decode(Refusal.self, from: data))?.error ?? "")
        }
    }

    private func get<T: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> T {
        let (data, response) = try await session.data(for: request(path, query: query))
        try check(response, data)
        return try JSONDecoder().decode(T.self, from: data)
    }

    /// Signs in and returns the cookie the web pages need, or nil when
    /// the server asks for no key.
    func signIn() async throws -> HTTPCookie? {
        struct Status: Decodable { var auth: String }
        let (data, response) = try await session.data(for: request("auth/status"))
        guard (response as? HTTPURLResponse)?.statusCode == 200, let status = try? JSONDecoder().decode(Status.self, from: data) else { throw Failure.notSomora }
        if status.auth == "off" { return nil }
        guard let key, !key.isEmpty else { throw Failure.wrongKey }
        let (answer, login) = try await session.data(for: request("auth/login", method: "POST", body: ["key": key]))
        try check(login, answer)
        let headers = (login as? HTTPURLResponse)?.allHeaderFields as? [String: String] ?? [:]
        guard let cookie = HTTPCookie.cookies(withResponseHeaderFields: headers, for: url).first else { throw Failure.notSomora }
        return cookie
    }

    func agents() async throws -> [AgentInfo] { try await get("agents") }

    /// The sessions: what is unread, and each agent's recent ones.
    func sessions() async throws -> (marks: [SessionRef: Activity.Marks], recent: [String: [RecentSession]]) {
        struct Row: Decodable { var agent: String, sessionId: String, unreadAt: String?, seenAt: String?, slug: String?, isMain: Bool?, lastActivity: String? }
        struct List: Decodable { var sessions: [Row] }
        let list: List = try await get("sessions")
        let marks = Dictionary(list.sessions.map { (SessionRef(agent: $0.agent, session: $0.sessionId), Activity.Marks(unreadAt: $0.unreadAt, seenAt: $0.seenAt)) }, uniquingKeysWith: { $1 })
        let recent = Dictionary(grouping: list.sessions, by: \.agent).mapValues { rows in
            RecentSession.pick(rows.map { RecentSession(id: $0.sessionId, slug: $0.slug, isMain: $0.isMain ?? ($0.sessionId == "main"), lastActivity: $0.lastActivity) })
        }
        return (marks, recent)
    }

    /// The server's version, e.g. "2026.1221.4"; nil when it is too old to say.
    func version() async throws -> String? {
        struct Version: Decodable { var version: String }
        let (data, response) = try await session.data(for: request("version"))
        if (response as? HTTPURLResponse)?.statusCode == 404 { return nil }
        try check(response, data)
        return try JSONDecoder().decode(Version.self, from: data).version
    }

    func inbox() async throws -> [InboxEntry] {
        struct List: Decodable { var entries: [InboxEntry] }
        let list: List = try await get("inbox")
        return list.entries
    }

    func history(_ ref: SessionRef, limit: Int) async throws -> [HistoryEvent] {
        struct Page: Decodable { var events: [HistoryEvent] }
        let page: Page = try await get("chat/history", query: [.init(name: "agent", value: ref.agent), .init(name: "session", value: ref.session), .init(name: "limit", value: String(limit))])
        return page.events
    }

    func markSeen(_ ref: SessionRef) async throws {
        let (data, response) = try await session.data(for: request("sessions/\(ref.agent)/\(ref.session)/seen", method: "POST", body: [:]))
        try check(response, data)
    }

    /// Makes a named session and returns its id. An existing one of that
    /// name is returned as it is.
    func createSession(agent: String, name: String) async throws -> String {
        struct Made: Decodable { var id: String }
        let (data, response) = try await session.data(for: request("agents/\(agent)/sessions", method: "POST", body: ["slug": name]))
        if (response as? HTTPURLResponse)?.statusCode != 409 { try check(response, data) }
        return try JSONDecoder().decode(Made.self, from: data).id
    }

    struct Paired: Decodable { var id: String, secret: String, name: String }
    /// The server's answer when it does not pair this Mac.
    struct PairingProblem: Error, Decodable { var error: String, suggestion: String? = nil }

    func pair(name: String, machine: String, model: String, os: String, description: String) async throws -> Paired {
        var body = ["name": name, "machine": machine, "model": model, "os": os]
        if !description.isEmpty { body["description"] = description }
        let (data, response) = try await session.data(for: request("clients", method: "POST", body: body))
        switch (response as? HTTPURLResponse)?.statusCode {
        case 404: throw PairingProblem(error: "This server is too old for it. It needs a newer somora.")
        case 400, 409: throw try JSONDecoder().decode(PairingProblem.self, from: data)
        default: try check(response, data)
        }
        return try JSONDecoder().decode(Paired.self, from: data)
    }

    /// The resources on the server that are the same machine over SSH.
    func otherNames(of id: String) async throws -> [String] {
        struct Client: Decodable { var id: String, sameMachineAs: [String] }
        struct List: Decodable { var clients: [Client] }
        let list: List = try await get("clients")
        return list.clients.first { $0.id == id }?.sameMachineAs ?? []
    }

    func unpair(_ id: String) async throws {
        let (data, response) = try await session.data(for: request("clients/\(id)", method: "DELETE"))
        if (response as? HTTPURLResponse)?.statusCode != 404 { try check(response, data) }
    }

    /// The server's events, until the connection ends. The server sends a
    /// heartbeat, so a silent connection is a dead one.
    func events(_ handle: (ActivityEvent) -> Void) async throws {
        var stream = try request("activity/stream")
        stream.timeoutInterval = 90
        let (bytes, response) = try await session.bytes(for: stream)
        try check(response, Data())
        var parser = EventStreamParser()
        for try await byte in bytes {
            if let raw = parser.feed(byte), let event = ActivityEvent(raw) { handle(event) }
        }
    }
}
