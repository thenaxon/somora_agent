import AppKit
import IOKit
import Network
import Observation

/// This Mac as a machine agents can use on the connected server: the
/// pairing, the line to the server, and what agents do here.
@Observable final class Device {
    enum Status: Equatable {
        case connecting
        case connected
        /// Not connected, with the reason.
        case waiting(String)
        /// The server does not know this Mac any more.
        case removed
    }

    private(set) var pairing: Pairing?
    private(set) var status = Status.connecting
    /// What agents do here right now, oldest first.
    private(set) var deeds: [DeviceDeed] = []
    /// What the person has to know about the pairing on this Mac.
    private(set) var problem: String?
    /// Grows with every line in the log.
    private(set) var logged = 0

    @ObservationIgnored var onChange: () -> Void = {}
    @ObservationIgnored private let client: ServerClient
    @ObservationIgnored private let file: PairingFile
    let log: DeviceLog
    @ObservationIgnored private let journal: Journal
    @ObservationIgnored let background: DeviceJobs
    /// The one place that sees windows for agents, whichever line asks.
    @ObservationIgnored let screen = DeviceScreen(cua: CuaDriver(
        program: Bundle.main.bundleURL.appending(path: "Contents/Helpers/cua-driver").path(percentEncoded: false),
        hostBundle: Bundle.main.bundleIdentifier ?? "ai.somora.mac"))
    /// The agent whose turn uses the screen here now.
    private(set) var controlling: String?
    /// After ⌃⌥⌘. stopped agents: show what still runs in the background.
    @ObservationIgnored var onStopped: () -> Void = {}
    @ObservationIgnored private lazy var stopKey = StopKey { [weak self] in self?.stopByKey() }
    /// What agents left running here: it goes on when access is paused.
    private(set) var left = Left()
    /// This Mac's other names on the server, over SSH.
    private(set) var otherNames: Set<String> = []
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var line: DeviceLine?
    /// The app turned to another server; nothing starts here any more.
    @ObservationIgnored private var isStopped = false
    @ObservationIgnored private let network = NWPathMonitor()
    @ObservationIgnored private var way: NWPath?
    /// Keeps macOS from slowing the app down in the background, where it
    /// would answer agents late. The Mac may sleep all the same.
    @ObservationIgnored private var awake: (any NSObjectProtocol)?

    var server: URL { client.url }

    init(client: ServerClient) {
        self.client = client
        let folder = URL.applicationSupportDirectory.appending(path: Bundle.main.bundleIdentifier ?? "ai.somora.mac", directoryHint: .isDirectory)
        file = PairingFile(url: folder.appending(path: "device.json"))
        log = DeviceLog(folder: folder.appending(path: "Activity", directoryHint: .isDirectory))
        journal = Journal(log)
        background = DeviceJobs(
            records: folder.appending(path: "Background", directoryHint: .isDirectory),
            // Not in the app's own folder: agents read there what came out.
            output: URL.libraryDirectory.appending(path: "Logs/somora", directoryHint: .isDirectory))
        pairing = file.pairing(with: client.url)
    }

    func start() {
        let screen = screen
        let shown: @Sendable (String?) -> Void = { [weak self] agent in
            DispatchQueue.main.async {
                guard let self else { return }
                self.controlling = agent
                self.onChange()
            }
        }
        Task { await screen.watch(shown) }
        stopKey.isOn = pairing?.allowsScreen == true
        connect()
        // It speaks up once at the start, which is no change.
        network.pathUpdateHandler = { [weak self] path in
            DispatchQueue.main.async {
                guard let self else { return }
                defer { self.way = path }
                if self.way != nil, self.way != path, path.status == .satisfied { self.wake() }
            }
        }
        network.start(queue: .global(qos: .utility))
    }

    func stop() {
        isStopped = true
        stopKey.isOn = false
        network.cancel()
        disconnect()
        stopScreen()
        journal.close()
    }

    /// The app ends, and with it what runs here for agents.
    func quit() {
        // First the line: a command ended by this must not look like one
        // that ended by itself.
        line?.cut()
        DeviceCommand.stopAll()
        // Cua ends by itself with the app; this is only sooner.
        stopScreen()
        for var deed in deeds where deed.outcome == nil {
            deed.outcome = "the app was quit"
            journal.add(deed)
        }
        journal.close()
    }

    /// After sleep or in another network: is the line still there?
    func wake() {
        guard pairing != nil, status != .removed else { return }
        if status == .connected, let line { line.check(within: 5) } else { connect() }
    }

    // MARK: What the person decides

    struct Refusal: Error {
        var text: String
        var suggestedName: String?
    }

    func pair(name: String, allows: Allows, screen: Bool = false, description: String) async throws(Refusal) {
        let server = client.url
        guard await Task.detached(operation: { PrivateLine.leads(to: server) }).value else { throw Refusal(text: Self.notPrivate) }
        let made: ServerClient.Paired
        do {
            made = try await client.pair(name: name, machine: ThisMac.mark(Self.hardwareNumber), model: Self.model, os: DeviceInfo.system, description: description)
        } catch let problem as ServerClient.PairingProblem {
            throw Refusal(text: problem.error, suggestedName: problem.suggestion)
        } catch { throw Refusal(text: error.localizedDescription) }
        let pairing = Pairing(id: made.id, secret: made.secret, name: made.name, allows: allows, screen: screen)
        do { try file.set(pairing, with: server) } catch {
            // Without its secret this Mac could not come back.
            try? await client.unpair(made.id)
            throw Refusal(text: "The pairing could not be stored: \(error.localizedDescription)")
        }
        self.pairing = pairing
        stopKey.isOn = pairing.allowsScreen
        connect()
        onChange()
    }

    private func stopScreen() {
        let screen = screen
        Task { await screen.stop() }
    }

    func set(allows: Allows, screen: Bool) {
        change {
            $0.allows = allows
            $0.screen = screen
        }
    }
    func set(isPaused: Bool) { change { $0.isPaused = isPaused } }

    /// The shortcut: like Pause Agent Access, and then what runs on.
    private func stopByKey() {
        guard let pairing else { return }
        if !pairing.isPaused { set(isPaused: true) }
        Task {
            await lookForLeft()
            if !left.isEmpty { onStopped() }
        }
    }

    private func change(_ edit: (inout Pairing) -> Void) {
        guard var pairing else { return }
        edit(&pairing)
        // In force at once, whatever happens to the file.
        self.pairing = pairing
        line?.allow(pairing.allows, isPaused: pairing.isPaused, screen: pairing.allowsScreen)
        // Without a line, too: Cua does not wait for the next connection to
        // end. With one, the line stops it in order with the changes.
        if line == nil, pairing.isPaused || !pairing.allowsScreen { stopScreen() }
        stopKey.isOn = pairing.allowsScreen
        store()
        onChange()
    }

    private func store() {
        do {
            try file.set(pairing, with: client.url)
            problem = nil
        } catch {
            complain("the pairing was not stored", error)
            problem = "This could not be stored and holds only until somora quits: \(error.localizedDescription)"
        }
    }

    /// Ends it on both sides. The server's answer is not waited for here:
    /// nothing reaches this Mac any more either way.
    func unpair() async -> String? {
        guard let id = pairing?.id else { return nil }
        let wasRemoved = status == .removed
        disconnect()
        stopScreen()
        pairing = nil
        stopKey.isOn = false
        store()
        onChange()
        if wasRemoved { return nil }
        do { try await client.unpair(id) } catch { return "This Mac is closed to agents. The server did not confirm it, so its name may still be listed there: \(error.localizedDescription)" }
        return nil
    }

    // MARK: The line

    private func disconnect() {
        work?.cancel()
        work = nil
        line = nil
        if let awake { ProcessInfo.processInfo.endActivity(awake) }
        awake = nil
    }

    private func connect() {
        disconnect()
        guard let pairing, !isStopped else { return }
        status = .connecting
        awake = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Agents can use this Mac")
        work = Task { [weak self] in await self?.run(pairing.id, pairing.secret) }
    }

    private static let notPrivate = "The connection to this server is not encrypted, so agents cannot use this Mac over it. Connect with https://, over Tailscale, or to a server on this Mac."

    private func run(_ id: String, _ secret: String) async {
        let server = client.url
        var attempt = 0
        while !Task.isCancelled, pairing != nil {
            var pause = min(30, 1 << min(attempt, 5))
            attempt += 1
            let way = await Task.detached { PrivateLine.way(to: server) }.value
            // Read only now: the person may have changed it meanwhile.
            guard !Task.isCancelled, let pairing else { return }
            if way == nil {
                set(.waiting(Self.notPrivate))
                pause = 30
            }
            if let way {
                let line = DeviceLine(server: way, device: "\(id):\(secret)", pairing: pairing, background: background, screen: screen) { [weak self, journal] event in
                    // Written down also when the person has moved on to
                    // another server meanwhile.
                    if case .deed(let deed) = event, deed.outcome != nil { journal.add(deed) }
                    self?.handle(event)
                }
                self.line = line
                let end = await line.run()
                if Task.isCancelled { return }
                self.line = nil
                if line.wasConnected { attempt = 1; pause = 1 }
                switch end {
                case .removed:
                    set(.removed)
                    stopScreen()
                    return
                case .replaced:
                    set(.waiting("This Mac is connected from another copy of the app."))
                    pause = 30
                case .otherVersion(let text):
                    set(.waiting("The app and the server do not match: \(text)"))
                    pause = 30
                case .lost(let text): set(.waiting(text))
                }
            }
            try? await Task.sleep(for: .seconds(pause))
        }
    }

    private func set(_ status: Status) {
        guard self.status != status else { return }
        self.status = status
        onChange()
    }

    private func handle(_ event: DeviceLine.Event) {
        switch event {
        case .connected(let name):
            set(.connected)
            rename(name)
            Task { await self.askOtherNames() }
        case .renamed(let name): rename(name)
        case .deed(let deed): note(deed)
        }
    }

    private func rename(_ name: String) {
        guard let was = pairing?.name, was != name else { return }
        pairing?.name = name
        store()
        onChange()
    }

    private func askOtherNames() async {
        guard let id = pairing?.id, let names = try? await client.otherNames(of: id), pairing?.id == id else { return }
        otherNames = Set(names)
    }

    /// A terminal on the resource of this name is here on this Mac. A shell
    /// over SSH may be another user's, so that one goes the way asked for;
    /// for a tmux session it is checked here first.
    func isHere(_ resource: String, tmux: String?) -> Bool {
        pairing.map { $0.name == resource || (tmux != nil && otherNames.contains(resource)) } ?? false
    }

    // MARK: What goes on by itself

    struct Left: Equatable {
        var jobs: [DeviceJobs.Record] = []
        var sessions: [DeviceTmux.Session] = []
        var isEmpty: Bool { jobs.isEmpty && sessions.isEmpty }
    }

    func lookForLeft() async {
        let background = background
        async let sessions = DeviceTmux.sessions()
        let now = await Left(jobs: Task.detached { background.running() }.value, sessions: sessions)
        if now != left { left = now }
    }

    func end(_ job: DeviceJobs.Record) async {
        try? await background.stopForPerson(job.id)
        try? await Task.sleep(for: .milliseconds(200))
        await lookForLeft()
    }

    func end(_ session: DeviceTmux.Session) async {
        await DeviceTmux.end(session)
        await lookForLeft()
    }

    private func note(_ deed: DeviceDeed) {
        if deed.isPerson {
            if deed.outcome != nil { logged += 1 }
            return
        }
        if deed.outcome == nil {
            guard journal.isRepeat(deed) else {
                deeds.append(deed)
                onChange()
                return
            }
            // Watching is nothing to show each time, unless it takes long.
            waiting.insert(deed.id)
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(1))
                guard let self, waiting.remove(deed.id) != nil else { return }
                deeds.append(deed)
                onChange()
            }
            return
        } else if waiting.remove(deed.id) != nil {
            logged += 1
            return
        } else {
            if let at = deeds.firstIndex(where: { $0.id == deed.id }) { deeds[at] = deed }
            logged += 1
            // A moment longer, or a quick one would never be seen.
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(max(0, 1.5 - Date.now.timeIntervalSince(deed.started))))
                self?.deeds.removeAll { $0.id == deed.id }
                self?.onChange()
            }
        }
        onChange()
    }

    @ObservationIgnored private var waiting: Set<UUID> = []

    // MARK: This Mac

    private static var hardwareNumber: String {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPlatformExpertDevice"))
        defer { IOObjectRelease(service) }
        return IORegistryEntryCreateCFProperty(service, "IOPlatformUUID" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? String ?? ThisMac.computerName
    }

    private static var model: String {
        var size = 0
        sysctlbyname("hw.model", nil, &size, nil, 0)
        var text = [UInt8](repeating: 0, count: size)
        sysctlbyname("hw.model", &text, &size, nil, 0)
        return String(decoding: text.prefix { $0 != 0 }, as: UTF8.self)
    }
}

/// Writes down what agents did.
private final class Journal {
    private let log: DeviceLog
    private var repeats = DeedRepeats()
    private var isClosed = false

    init(_ log: DeviceLog) { self.log = log }

    func isRepeat(_ deed: DeviceDeed) -> Bool { repeats.isRepeat(deed) }
    func add(_ deed: DeviceDeed) { write(isClosed ? [deed] : repeats.add(deed)) }
    /// Nothing is held back any more: what still comes is written at once.
    func close() {
        isClosed = true
        write(repeats.settle())
    }

    private func write(_ deeds: [DeviceDeed]) {
        for deed in deeds { do { try log.add(deed) } catch { complain("the activity was not written down", error) } }
    }
}

private func complain(_ what: String, _ error: any Error) { log.error("\(what, privacy: .public): \(error.localizedDescription, privacy: .public)") }

/// One connection to the server's `/clients/connect`, from hello to its end.
final class DeviceLine {
    enum Event: Sendable {
        case connected(name: String)
        case renamed(String)
        case deed(DeviceDeed)
    }

    enum End {
        case lost(String)
        case removed
        case replaced
        case otherVersion(String)
    }

    private static let session = makeSession(isEncrypted: true)
    private static let plainSession = makeSession(isEncrypted: false)

    private static func makeSession(isEncrypted: Bool) -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.timeoutIntervalForRequest = 20
        // Through a proxy it would be another way than the one checked.
        if !isEncrypted { configuration.connectionProxyDictionary = [:] }
        return URLSession(configuration: configuration)
    }

    private let socket: URLSessionWebSocketTask
    private let host: DeviceHost
    private let hello: DeviceHello
    private let handle: @MainActor (Event) -> Void
    private(set) var wasConnected = false
    private var changes: Task<Void, Never>?
    private var news: Task<Void, Never>?
    /// What the person chose last, for the server.
    private var state: DeviceState

    init(server: URL, device: String, pairing: Pairing, background: DeviceJobs, screen: DeviceScreen, handle: @escaping @MainActor (Event) -> Void) {
        var parts = URLComponents(url: server.appending(path: "clients/connect"), resolvingAgainstBaseURL: false)!
        parts.scheme = server.scheme?.lowercased() == "https" ? "wss" : "ws"
        var request = URLRequest(url: parts.url!)
        request.setValue(device, forHTTPHeaderField: "X-Somora-Device")
        let socket = (parts.scheme == "wss" ? Self.session : Self.plainSession).webSocketTask(with: request)
        socket.maximumMessageSize = 32 * 1024 * 1024
        self.socket = socket
        self.handle = handle
        host = DeviceHost(
            allows: pairing.allows, isPaused: pairing.isPaused, screen: pairing.allowsScreen, display: screen,
            searcher: Bundle.main.bundleURL.appending(path: "Contents/Helpers/rg").path(percentEncoded: false),
            background: background,
            // A failed send shows when receiving ends, too.
            send: { message in
                switch message {
                case .text(let text): try? await socket.send(.string(String(decoding: text, as: UTF8.self)))
                case .data(let data): try? await socket.send(.data(data))
                }
            },
            // In order: a begin after its end would stay forever.
            onDeed: { deed in DispatchQueue.main.async { handle(.deed(deed)) } })
        state = DeviceState(allows: pairing.allows, paused: pairing.isPaused, screen: pairing.allowsScreen)
        let info = DeviceInfo.now()
        hello = DeviceHello(
            app: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?",
            allows: pairing.allows, paused: pairing.isPaused, screen: pairing.allowsScreen, home: info.home, user: info.user, host: info.host, os: info.os,
            programs: DeviceTmux.program == nil ? [] : ["tmux"],
            hostKeys: DeviceInfo.hostKeys())
    }

    func allow(_ allows: Allows, isPaused: Bool, screen: Bool) {
        // One after the other: the last word of the person has to win.
        let before = changes, host = host
        let change = Task {
            await before?.value
            await host.set(allows: allows, isPaused: isPaused, screen: screen)
        }
        changes = change
        // Told to the server separately: a slow line must not hold up the
        // next change here.
        state = DeviceState(allows: allows, paused: isPaused, screen: screen)
        tell(after: change)
    }

    /// The last choice, to the server, after what was told before it. Also
    /// once it has welcomed this Mac: what changed while it was greeting
    /// would otherwise be lost there.
    private func tell(after change: Task<Void, Never>? = nil) {
        let earlier = news, socket = socket, state = state
        news = Task {
            await change?.value
            await earlier?.value
            if let text = try? JSONEncoder().encode(state) { try? await socket.send(.string(String(decoding: text, as: UTF8.self))) }
        }
    }

    /// Ends the line when the server does not answer in time.
    func check(within seconds: Double) {
        let socket = socket
        let limit = Task {
            try await Task.sleep(for: .seconds(seconds))
            socket.cancel()
        }
        // Not awaited: a ping on a dead line is never answered.
        socket.sendPing { problem in
            if problem == nil { limit.cancel() } else { socket.cancel() }
        }
    }

    func cut() { socket.cancel() }

    func run() async -> End {
        let socket = socket, host = host
        socket.resume()
        let beat = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(25))
                guard !Task.isCancelled else { return }
                self?.check(within: 15)
            }
        }
        let end = await withTaskCancellationHandler { () async -> End in
            do {
                try await socket.send(.string(String(decoding: JSONEncoder().encode(hello), as: UTF8.self)))
                while true {
                    let message = try await socket.receive()
                    if Task.isCancelled { return .lost("") }
                    switch message {
                    case .string(let text):
                        guard let message = try? JSONDecoder().decode(ServerMessage.self, from: Data(text.utf8)) else { continue }
                        switch message {
                        case .welcome(let name):
                            wasConnected = true
                            tell()
                            handle(.connected(name: name))
                        case .name(let name): handle(.renamed(name))
                        default: await host.receive(message)
                        }
                    case .data(let frame): await host.receive(frame)
                    @unknown default: break
                    }
                }
            } catch { return reason(error) }
        } onCancel: { socket.cancel(with: .goingAway, reason: nil) }
        beat.cancel()
        socket.cancel()
        await host.close()
        return end
    }

    private func reason(_ error: any Error) -> End {
        if (socket.response as? HTTPURLResponse)?.statusCode == 401 { return .removed }
        let text = socket.closeReason.map { String(decoding: $0, as: UTF8.self) } ?? ""
        switch socket.closeCode.rawValue {
        case 4001: return .replaced
        case 4004: return .removed
        case 4010: return .otherVersion(text)
        default: return .lost(wasConnected ? "The connection was lost." : error.localizedDescription)
        }
    }
}
