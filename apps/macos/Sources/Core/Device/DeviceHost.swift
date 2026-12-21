import Foundation

/// What an agent did or wanted to do here, for the menu bar and the log.
nonisolated struct DeviceDeed: Identifiable, Equatable, Sendable {
    let id: UUID
    let agent: String
    let session: String?
    /// read, write, list, search, run …
    let kind: String
    /// The command or path.
    let what: String
    var started: Date
    /// nil while it runs.
    var outcome: String?
    var ended: Date?

    /// Without what somora puts in front of tmux commands, which says
    /// nothing. Only that very text: any other change of the path shows.
    var command: String { what.hasPrefix(Self.path) ? String(what.dropFirst(Self.path.count)) : what }
    private static let path = #"PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; export PATH; "#

    /// The person, who opened a terminal on this Mac in the web client.
    var isPerson: Bool { agent == "you" }

    /// Kinds of what agents do on the screen; never merged in the log.
    static let screenKinds: Set<String> = ["windows", "look", "open", "click", "double_click", "right_click", "type", "set", "select", "press", "scroll", "drag", "menu"]
}

/// Does what comes over one line, as far as the person allows it. Level
/// and pause are checked before anything happens, here and nowhere else.
actor DeviceHost {
    enum Message: Sendable {
        case text(Data)
        case data(Data)
    }

    private struct Job {
        let request: DeviceRequest
        var deed: DeviceDeed?
        var command: DeviceCommand?
        /// What was sent for a file, until all of it is there.
        var content: Data?
        let permit = Permit()
        /// What does it; ended with the job.
        var work: Task<Void, Never>?

        /// Ended from outside: what looks at the screen stops between its
        /// steps. Commands have their own stop.
        func interrupt() { if request.op == "screen" { work?.cancel() } }
    }

    /// Asked right before a file is changed: macOS may hold a call until
    /// the person has answered a question, and by then it can be over.
    final class Permit: @unchecked Sendable {
        private let lock = NSLock()
        private var isOver = false
        func end() { lock.withLock { isOver = true } }
        func check() throws { if lock.withLock({ isOver }) { throw DeviceFailure("stopped") } }
    }

    private static let files = DispatchQueue(label: "ai.somora.files", attributes: .concurrent)
    /// For all files on their way together, more than any tool sends; a
    /// wrong server must not fill the memory.
    private static let largestFile = 256 * 1024 * 1024

    private var allows: Allows
    private var isPaused: Bool
    /// With files and commands: agents also see and use windows.
    private var screen: Bool
    private let display: (any ScreenAccess)?
    private var jobs: [UInt32: Job] = [:]
    private var isClosed = false
    private let searcher: String
    private let background: DeviceJobs
    private let send: @Sendable (Message) async -> Void
    private let onDeed: @Sendable (DeviceDeed) -> Void

    /// `searcher`: where ripgrep is.
    init(allows: Allows, isPaused: Bool, screen: Bool = false, display: (any ScreenAccess)? = nil, searcher: String, background: DeviceJobs, send: @escaping @Sendable (Message) async -> Void, onDeed: @escaping @Sendable (DeviceDeed) -> Void) {
        self.allows = allows
        self.isPaused = isPaused
        self.screen = screen
        self.display = display
        self.searcher = searcher
        self.background = background
        self.send = send
        self.onDeed = onDeed
    }

    /// The person changed it. What runs and is no longer allowed stops.
    /// All of it at once; the server hears of it afterwards.
    func set(allows: Allows, isPaused: Bool, screen: Bool = false) {
        self.allows = allows
        self.isPaused = isPaused
        self.screen = screen
        var messages: [Data] = []
        for (id, job) in jobs where refusal(job.request.op) != nil {
            job.command?.stop()
            job.interrupt()
            if let text = failed(id, DeviceFailure("stopped")) { messages.append(text) }
        }
        let send = send
        Task { [messages] in for text in messages { await send(.text(text)) } }
        // Cua ends in the background, in order: a look allowed again later
        // waits for it, so a stop from before cannot end it.
        if let display, refusal("screen") != nil {
            let before = screenStops
            screenStops = Task {
                await before?.value
                await display.stop()
            }
        }
    }

    /// Stops of the screen still under way; a new look comes after them.
    private var screenStops: Task<Void, Never>?

    /// The line is gone: direct commands end with it, and so does the
    /// use of the screen through it.
    func close() {
        isClosed = true
        for (id, job) in jobs {
            job.command?.stop()
            job.interrupt()
            finish(id, "connection lost")
        }
        if let display { Task { await display.endControl() } }
    }

    func receive(_ message: ServerMessage) async {
        guard !isClosed else { return }
        switch message {
        case .open(let request): await open(request)
        case .end(let id):
            guard let job = jobs[id], let content = job.content else { return }
            jobs[id]?.content = nil
            let permit = job.permit
            Task { await self.perform(id, content, permit) }
        case .resize(let id, let size): jobs[id]?.command?.resize(size)
        case .cancel(let id):
            jobs[id]?.command?.stop()
            jobs[id]?.interrupt()
            finish(id, "stopped by somora")
        case .welcome, .name, .unknown: break
        }
    }

    func receive(_ frame: Data) async {
        guard let (id, channel, data) = DeviceProtocol.parse(frame), channel == DeviceProtocol.Channel.input, let job = jobs[id] else { return }
        if let command = job.command {
            command.write(data)
        } else if job.content != nil {
            if jobs.values.reduce(data.count, { $0 + ($1.content?.count ?? 0) }) > Self.largestFile { return await fail(id, DeviceFailure("too-large", "The file is too large to be sent.")) }
            jobs[id]?.content?.append(data)
        }
    }

    // MARK: One operation

    private func refusal(_ op: String) -> DeviceFailure? {
        if op == "info" { return nil }
        if isPaused { return DeviceFailure("paused") }
        switch allows {
        case .nothing: return DeviceFailure("nothing-allowed")
        // A list of what it allows: whatever comes new is not among it.
        case .files: return Self.fileOps.contains(op) ? nil : DeviceFailure("files-only")
        case .filesAndCommands: return op == "screen" && !screen ? DeviceFailure("no-screen") : nil
        }
    }

    private static let fileOps: Set<String> = ["stat", "realpath", "list", "read", "mkdir", "write", "search"]

    private func open(_ request: DeviceRequest) async {
        let id = request.id
        guard jobs[id] == nil else { return }
        var job = Job(request: request)
        // Looking a path up before the real call is not worth a line, nor
        // giving up the screen.
        if !["info", "stat", "realpath", "job-status"].contains(request.op), !(request.op == "screen" && request.action == "release") {
            let kind = request.op != "screen" ? request.op : request.action == "act" ? request.verb ?? "act" : request.action ?? "screen"
            job.deed = DeviceDeed(id: UUID(), agent: request.agent, session: request.session, kind: kind, what: request.op == "screen" ? Self.aboutScreen(request) : request.command ?? request.job.map(aboutJob) ?? (request.pattern.map { "\($0)  in " } ?? "") + (request.path ?? ""), started: .now)
        }
        jobs[id] = job
        if let refusal = refusal(request.op) { return await fail(id, refusal) }
        if let deed = job.deed { onDeed(deed) }
        if request.op == "write" {
            jobs[id]?.content = Data()
        } else {
            // Made here and not when it starts: keys typed right after the
            // request are already for it.
            if request.op == "run", let command = request.command {
                jobs[id]?.command = DeviceCommand(shell: command, folder: request.cwd ?? NSHomeDirectory(), terminal: request.terminal, timeout: request.timeoutMs, maxOutput: request.maxOutput)
            }
            let permit = job.permit
            jobs[id]?.work = Task { await self.perform(id, Data(), permit) }
        }
    }

    /// `permit` is the job's own: its number may be in use again by the
    /// time this runs, and then nothing is done under it.
    private func perform(_ id: UInt32, _ content: Data, _ permit: Permit) async {
        guard let job = jobs[id], job.permit === permit else { return }
        await Self.$current.withValue(permit) { await self.perform(id, content, job) }
    }

    /// The permit of the job the running task works for; done, fail and
    /// every step check it.
    @TaskLocal private static var current: Permit?

    private func owns(_ id: UInt32, _ permit: Permit?) -> Bool {
        guard let job = jobs[id] else { return false }
        return permit.map { $0 === job.permit } ?? true
    }

    /// The job of this task is still the one under this number.
    private func isCurrent(_ id: UInt32) -> Bool {
        guard let job = jobs[id] else { return false }
        return Self.current.map { $0 === job.permit } ?? true
    }

    private func perform(_ id: UInt32, _ content: Data, _ job: Job) async {
        let request = job.request, permit = job.permit
        // Allowed when it was asked for; still so now that it happens?
        if let refusal = refusal(request.op) { return await fail(id, refusal) }
        do {
            let path = request.path ?? ""
            switch request.op {
            case "info": await done(id, DeviceInfo.now())
            case "stat": await done(id, try await Self.onDisk { try DeviceFiles.about(path) })
            case "realpath": await done(id, try await Self.onDisk { try DeviceFiles.resolve(path) })
            case "list": await done(id, try await Self.onDisk { try DeviceFiles.list(path) })
            case "mkdir":
                try await Self.onDisk { try DeviceFiles.makeFolder(path, permit.check) }
                await done(id, true)
            case "write":
                try await Self.onDisk { try DeviceFiles.write(path, content, mode: request.mode ?? "", permissions: request.permissions, permit.check) }
                await done(id, true, "\(content.count) bytes")
            case "read": try await read(id, path)
            case "search":
                _ = try await Self.onDisk { try DeviceFiles.resolve(path) }
                try await run(id, DeviceCommand(searcher, DeviceFiles.searchArguments(request, in: path), folder: "/", timeout: request.timeoutMs, maxOutput: request.maxOutput))
            case "job-start":
                guard let name = request.job, let command = request.command else { throw DeviceFailure("bad-request", "No command was given.") }
                let background = background
                // Started and then told: a pause in between does not end it
                // any more than one a moment later.
                await done(id, try await Self.onDisk { try background.start(name, command, folder: request.cwd, agent: request.agent, session: request.session, permit.check) }, "runs in the background")
            case "job-status": await done(id, try background.report(request.job ?? ""))
            case "job-log":
                let send = send
                await done(id, try await background.tail(request.job ?? "", most: min(request.maxOutput ?? 0, 16 * 1024 * 1024)) { channel, data in
                    try permit.check()
                    await send(.data(DeviceProtocol.frame(id, channel, data)))
                })
            case "job-kill":
                let delivered = try background.signal(request.job ?? "", request.signal ?? "")
                await done(id, ["delivered": delivered], delivered ? "told to stop" : "had ended")
            case "run":
                guard let command = job.command else { throw DeviceFailure("bad-request", "No command was given.") }
                try await run(id, command)
            case "screen": try await screen(id, request)
            default: throw DeviceFailure("unknown-operation", "This version of the somora app does not know '\(request.op)'.")
            }
        } catch {
            await fail(id, error as? DeviceFailure ?? DeviceFailure("failed", error.localizedDescription))
        }
    }

    /// Windows and what is in them. Titles, labels, typed text and
    /// pictures do not go into the log, only which program.
    private func screen(_ id: UInt32, _ request: DeviceRequest) async throws {
        guard let display else { throw DeviceFailure("no-screen") }
        await screenStops?.value
        // Allowed when it began; still so after waiting for a stop?
        if let refusal = refusal("screen") { throw refusal }
        // Still this very job? Its number may be in use again after a
        // stop; nothing goes out under it then.
        func isOurs() -> Bool { isCurrent(id) }
        switch request.action {
        case "windows":
            let windows = try await display.windows(app: request.app)
            guard isOurs() else { return }
            await done(id, ["windows": windows], "\(windows.count) window\(windows.count == 1 ? "" : "s")")
        case "look":
            guard let window = request.window else { throw DeviceFailure("bad-request", "No window was given.") }
            let (look, picture) = try await display.look(window, find: request.find, picture: request.picture ?? true, maxEdge: request.maxEdge ?? 0, who: "\(request.agent)\n\(request.session ?? "")")
            if let picture {
                for at in stride(from: 0, to: picture.count, by: DeviceProtocol.piece) {
                    guard isOurs() else { return }
                    await send(.data(DeviceProtocol.frame(id, DeviceProtocol.Channel.output, picture.subdata(in: at..<min(at + DeviceProtocol.piece, picture.count)))))
                }
            }
            guard isOurs() else { return }
            await done(id, look, "looked at \(look.window.app)\(picture == nil ? "" : ", with a picture")")
        case "open":
            let opened = try await display.open(app: request.app, file: request.file, url: request.url, who: who(request))
            guard isOurs() else { return }
            await done(id, opened, "\(opened.outcome) in \(opened.app)")
        case "act":
            guard let window = request.window, let verb = request.verb else { throw DeviceFailure("bad-request", "No window or hand was given.") }
            let act = ScreenAct(
                verb: verb, window: window, element: request.element, x: request.x, y: request.y, to: request.to, toX: request.toX, toY: request.toY,
                text: request.text, value: request.value, keys: request.keys, direction: request.direction, amount: request.amount, menu: request.menu,
                front: request.front ?? false, picture: request.picture ?? false, maxEdge: request.maxEdge ?? 0)
            let (acted, picture) = try await display.act(act, who: who(request))
            if let picture {
                for at in stride(from: 0, to: picture.count, by: DeviceProtocol.piece) {
                    guard isOurs() else { return }
                    await send(.data(DeviceProtocol.frame(id, DeviceProtocol.Channel.output, picture.subdata(in: at..<min(at + DeviceProtocol.piece, picture.count)))))
                }
            }
            guard isOurs() else { return }
            await done(id, acted, Self.aboutActed(acted))
        case "release":
            let released = await display.release(who: who(request), ended: request.ended ?? false)
            guard isOurs() else { return }
            await done(id, ["released": released])
        default: throw DeviceFailure("unknown-operation", "This version of the somora app does not know the screen action '\(request.action ?? "")'.")
        }
    }

    private func who(_ request: DeviceRequest) -> ScreenWho {
        ScreenWho(agent: request.agent, session: request.session ?? "", turn: request.turn)
    }

    /// "sent in TextEdit: 12 of 40 characters arrived, in front"
    static func aboutActed(_ acted: ScreenActed) -> String {
        var text = "\(acted.outcome) in \(acted.app)"
        if let why = acted.why, acted.outcome != "done" { text += ": \(ScreenWords.why[why] ?? why)" }
        if let arrived = acted.arrived, let of = acted.of, arrived != of { text += "\(acted.why == nil || acted.outcome == "done" ? ":" : ",") \(arrived) of \(of) characters arrived" }
        if acted.closed == true { text += ", the window closed" }
        if acted.front { text += ", in front" }
        return text
    }

    static func aboutScreen(_ request: DeviceRequest) -> String {
        switch request.action {
        case "windows": request.app.map { "windows of \($0)" } ?? "all windows"
        case "look": "window w\(request.window ?? 0)"
        case "open": request.app.map { "the program \($0)" } ?? (request.file != nil ? "a file" : "a web address")
        case "act":
            // What it did, never what it typed or chose.
            "\(ScreenWords.deed(request)) in window w\(request.window ?? 0)"
        default: request.action ?? ""
        }
    }

    private func read(_ id: UInt32, _ path: String) async throws {
        let fd = try await Self.onDisk { try DeviceFiles.openForReading(path) }
        defer { Darwin.close(fd) }
        var total = 0
        while isCurrent(id), let piece = try await Self.onDisk({ try DeviceFiles.readPiece(fd) }) {
            guard isCurrent(id) else { return }
            total += piece.count
            await send(.data(DeviceProtocol.frame(id, DeviceProtocol.Channel.output, piece)))
        }
        await done(id, true, "\(total) bytes")
    }

    private func run(_ id: UInt32, _ command: DeviceCommand) async throws {
        guard isCurrent(id) else { return }
        jobs[id]?.command = command
        let send = send, mine = Self.current
        let result = try await command.run { [weak self] channel, data in
            // Its number may be in use again once it was stopped.
            guard await self?.owns(id, mine) == true else { return }
            await send(.data(DeviceProtocol.frame(id, channel, data)))
        }
        let outcome = result.ended == "timeout" ? "stopped at the time limit" : result.code.map { "code \($0)" } ?? "signal \(result.signal ?? "?")"
        await done(id, result, outcome)
    }

    /// Not on the threads everything else shares: a question by macOS
    /// about a folder holds the call until the person has answered.
    private static func onDisk<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { waiting in
            files.async { waiting.resume(with: Result(catching: work)) }
        }
    }

    /// A background command by what it runs; its number says nothing.
    private func aboutJob(_ id: String) -> String { (try? background.command(of: id)) ?? id }

    // MARK: Its end

    private struct Done<T: Encodable>: Encodable {
        var t = "done"
        var id: UInt32
        var result: T
    }
    private struct Failed: Encodable {
        var t = "fail"
        var id: UInt32
        var code: String
        var message: String
    }

    private func done(_ id: UInt32, _ result: some Encodable, _ outcome: String = "ok") async {
        guard finish(id, outcome), let text = try? JSONEncoder().encode(Done(id: id, result: result)) else { return }
        await send(.text(text))
    }

    private func fail(_ id: UInt32, _ failure: DeviceFailure) async {
        if let text = failed(id, failure) { await send(.text(text)) }
    }

    /// Ends it; what the server is told, or nil when it had already ended.
    private func failed(_ id: UInt32, _ failure: DeviceFailure) -> Data? {
        let words = ["paused": "refused: paused", "nothing-allowed": "refused: nothing is allowed", "files-only": "refused: files only", "no-screen": "refused: not the screen", "no-rights": "refused: macOS has not given the right", "locked": "refused: locked", "protected": "refused: only for you", "macos-asks": "refused: macOS is asking you", "app-files": "refused: belongs to somora", "stopped": "stopped by you", "no-window": "the window is closed"].merging(ScreenWords.failures) { a, _ in a }
        // On the screen the reason may quote a window; the log says only what kind of failure.
        let isScreen = jobs[id]?.request.op == "screen"
        guard finish(id, words[failure.code] ?? (isScreen ? "failed" : failure.message)) else { return nil }
        return try? JSONEncoder().encode(Failed(id: id, code: failure.code, message: failure.message))
    }

    /// False when it had already ended.
    @discardableResult
    private func finish(_ id: UInt32, _ outcome: String) -> Bool {
        guard isCurrent(id), let job = jobs.removeValue(forKey: id) else { return false }
        job.permit.end()
        if var deed = job.deed {
            deed.outcome = outcome
            deed.ended = .now
            onDeed(deed)
        }
        return true
    }
}

nonisolated struct DeviceInfo: Encodable, Sendable {
    var home: String
    var user: String
    var host: String
    var os: String
    var uptime: String

    static func now() -> DeviceInfo {
        var start = timeval(), size = MemoryLayout<timeval>.size
        sysctlbyname("kern.boottime", &start, &size, nil, 0)
        let minutes = max(0, (Int(Date.now.timeIntervalSince1970) - start.tv_sec) / 60)
        let days = minutes / 1440
        return DeviceInfo(
            home: NSHomeDirectory(), user: NSUserName(), host: hostName,
            os: system, uptime: "up \(days > 0 ? "\(days) day\(days == 1 ? "" : "s"), " : "")\(minutes % 1440 / 60):\(String(format: "%02d", minutes % 60))")
    }

    /// Not ProcessInfo's: that one asks the network and can hold the app
    /// up for half a minute.
    static var hostName: String {
        var name = [CChar](repeating: 0, count: 256)
        guard gethostname(&name, name.count - 1) == 0 else { return "" }
        return name.withUnsafeBufferPointer { String(cString: $0.baseAddress!) }
    }

    static var system: String {
        let v = ProcessInfo.processInfo.operatingSystemVersion
        return "macOS \(v.majorVersion).\(v.minorVersion)\(v.patchVersion > 0 ? ".\(v.patchVersion)" : "")"
    }

    /// The public keys sshd shows, by which the server sees that an SSH
    /// resource is this same Mac.
    static func hostKeys(in folder: String = "/etc/ssh") -> [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: folder)) ?? []).filter { $0.hasPrefix("ssh_host_") && $0.hasSuffix(".pub") }.sorted().compactMap {
            let parts = (try? String(contentsOfFile: "\(folder)/\($0)", encoding: .utf8))?.split(separator: " ") ?? []
            return parts.count > 1 ? String(parts[1]) : nil
        }
    }
}
