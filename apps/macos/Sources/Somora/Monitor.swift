import Foundation

/// Keeps the app's own connection to the server: whether it answers, who
/// is working, what is unread, what the inbox holds.
final class Monitor {
    enum State: Equatable {
        case connecting
        case online
        case offline(String)
    }

    private(set) var state = State.connecting { didSet { if state != oldValue { changed() } } }
    private(set) var activity = Activity() { didSet { if activity != oldValue { changed() } } }
    private(set) var agents: [AgentInfo] = [] { didSet { if agents != oldValue { changed() } } }
    private(set) var inbox: [InboxEntry] = [] { didSet { if inbox != oldValue { changed() } } }

    var onChange: () -> Void = {}
    /// Signed in: the cookie for the web pages (nil when none is needed).
    var onSignedIn: (HTTPCookie?) async -> Void = { _ in }
    var onWrongKey: (Error) -> Void = { _ in }
    var onEvent: (ActivityEvent) -> Void = { _ in }
    var onInboxNews: (InboxEntry) -> Void = { _ in }

    let client: ServerClient
    private var announcer = InboxAnnouncer()
    private var connection: Task<Void, Never>?
    private var refresh: Task<Void, Never>?

    init(client: ServerClient) { self.client = client }

    private func changed() { onChange() }

    /// Connects now, or again: after sleep, or when the person asks.
    func connect() {
        connection?.cancel()
        connection = Task { [weak self] in await self?.run() }
    }

    func stop() {
        connection?.cancel()
        refresh?.cancel()
    }

    private func run() async {
        var attempt = 0
        while !Task.isCancelled {
            do {
                let cookie = try await client.signIn()
                if Task.isCancelled { return }
                await onSignedIn(cookie)
                try await client.events { [self] event in
                    if event == .connected {
                        attempt = 0
                        state = .online
                        refreshAll()
                    }
                    if event == .card { refreshAll(after: 1) }
                    activity.apply(event)
                    onEvent(event)
                }
                if Task.isCancelled { return }
                state = .offline("The server ended the connection.")
            } catch ServerClient.Failure.wrongKey {
                state = .offline(ServerClient.Failure.wrongKey.localizedDescription)
                onWrongKey(ServerClient.Failure.wrongKey)
                return
            } catch {
                if Task.isCancelled { return }
                state = .offline(error.localizedDescription)
            }
            attempt += 1
            try? await Task.sleep(for: .seconds(min(10, attempt)))
        }
    }

    /// Reads the lists now and then once a minute.
    private func refreshAll(after seconds: Double = 0) {
        refresh?.cancel()
        refresh = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            while !Task.isCancelled {
                guard let self else { return }
                activity.listIsAskedFor()
                if let marks = try? await client.marks(), !Task.isCancelled { activity.merge(marks) }
                if let agents = try? await client.agents(), !Task.isCancelled { self.agents = agents }
                if let entries = try? await client.inbox(), !Task.isCancelled {
                    inbox = entries
                    announcer.news(in: entries).forEach(onInboxNews)
                }
                try? await Task.sleep(for: .seconds(60))
            }
        }
    }
}
