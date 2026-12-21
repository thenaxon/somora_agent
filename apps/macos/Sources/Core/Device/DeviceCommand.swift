import Foundation

/// A program running for an agent, in a session of its own: stopping it
/// reaches what it started. Its output is handed on piece by piece; the
/// next piece is read when the last one is on its way.
nonisolated final class DeviceCommand: @unchecked Sendable {
    struct Result: Encodable, Equatable, Sendable {
        var code: Int32?
        var signal: String?
        var truncated = false
        /// Why the end of the output was not waited for: `timeout`, or
        /// `held-open` when something left behind still holds it.
        var ended: String?
    }

    typealias Output = @Sendable (UInt8, Data) async -> Void

    private let executable: String
    private let arguments: [String]
    private let folder: String
    private let timeout: Int?
    private let maxOutput: Int?

    /// Guards everything below.
    private let queue = DispatchQueue(label: "ai.somora.command")
    private var terminal: TerminalSize?
    private var early = Data()
    private var waiting: CheckedContinuation<Result, any Error>?
    private var pid: pid_t = 0
    private var master: Int32 = -1
    private var readers: [Reader] = []
    private var exited: Int32?
    private var exitSource: (any DispatchSourceProcess)?
    private var passed = 0
    private var passedAtExit = 0
    private var result = Result()
    private var isStopped = false
    private var isFinished = false
    private let typing = DispatchQueue(label: "ai.somora.command.input")

    init(_ executable: String, _ arguments: [String], folder: String, terminal: TerminalSize? = nil, timeout: Int? = nil, maxOutput: Int? = nil) {
        self.executable = executable
        self.arguments = arguments
        self.folder = folder
        self.terminal = terminal
        self.timeout = timeout
        self.maxOutput = maxOutput
    }

    /// A command as the person would run it: in their login shell.
    convenience init(shell command: String, folder: String, terminal: TerminalSize? = nil, timeout: Int? = nil, maxOutput: Int? = nil) {
        self.init(Self.shell, ["-l", "-c", command], folder: folder, terminal: terminal, timeout: timeout, maxOutput: maxOutput)
    }

    static let shell: String = {
        let own = getpwuid(getuid()).flatMap { $0.pointee.pw_shell }.map { String(cString: $0) } ?? ""
        return access(own, X_OK) == 0 ? own : "/bin/zsh"
    }()

    static func environment(terminal: Bool) -> [String: String] {
        var out = ProcessInfo.processInfo.environment
        for name in out.keys where name.hasPrefix("XPC_") || name.hasPrefix("__CF") || name == "PWD" || name == "OLDPWD" { out[name] = nil }
        // Umlauts, but 1.5 and not 1,5, as scripts expect it and as over
        // SSH: the person's own region is not for agents.
        for name in out.keys where name.hasPrefix("LC_") { out[name] = nil }
        out["LANG"] = "en_US.UTF-8"
        out["TERM"] = terminal ? "xterm-256color" : nil
        return out
    }

    /// Runs it to its end.
    func run(_ output: @escaping Output) async throws -> Result {
        try await withCheckedThrowingContinuation { waiting in
            queue.async {
                self.waiting = waiting
                do { try self.start(output) } catch {
                    self.isFinished = true
                    self.waiting = nil
                    waiting.resume(throwing: error)
                }
            }
        }
    }

    /// Keys typed in its terminal. Before it runs they are kept for it.
    func write(_ data: Data) {
        queue.async {
            if self.pid == 0 { self.early.append(data) } else { self.type(data) }
        }
    }

    func resize(_ size: TerminalSize) {
        queue.async {
            if self.terminal != nil { self.terminal = size }
            if self.master >= 0 { Self.setSize(self.master, size) }
        }
    }

    /// Ends it now, with what it started: asked first, then forced.
    func stop() {
        queue.async {
            self.isStopped = true
            guard self.pid > 0, !self.isFinished else { return }
            let pid = self.pid
            killpg(pid, SIGTERM)
            killpg(pid, SIGCONT)
            self.queue.asyncAfter(deadline: .now() + 1) { if !self.isFinished { killpg(pid, SIGKILL) } }
        }
    }

    // MARK: On the queue

    private func type(_ data: Data) {
        // An end of its own: the number could belong to something else by
        // the time it is written to.
        let fd = master < 0 ? -1 : dup(master)
        guard fd >= 0 else { return }
        typing.async {
            defer { close(fd) }
            data.withUnsafeBytes { bytes in
                var done = 0
                while done < bytes.count {
                    let count = Darwin.write(fd, bytes.baseAddress! + done, bytes.count - done)
                    if count <= 0 { return }
                    done += count
                }
            }
        }
    }

    private func start(_ output: @escaping Output) throws {
        guard !isStopped else { throw DeviceFailure("stopped") }
        try Self.checkFolder(folder)

        var actions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&actions)
        defer { posix_spawn_file_actions_destroy(&actions) }
        var ours: [(UInt8, Int32)] = [], theirs: [Int32] = []
        // In a terminal a shell comes first: the leader of a session has
        // to open a terminal itself for it to be its own, or Ctrl-C does
        // nothing. What posix_spawn opens does not count.
        var program = [executable] + arguments
        defer { for fd in theirs { close(fd) } }
        if let terminal {
            let (here, there) = try Self.openTerminal(terminal)
            ours = [(DeviceProtocol.Channel.output, here.fd)]
            master = here.fd
            theirs = [there]
            program = ["/bin/sh", "-c", ": <\"$0\"; exec \"$@\"", here.name] + program
            posix_spawn_file_actions_addopen(&actions, 0, here.name, O_RDWR, 0)
            posix_spawn_file_actions_adddup2(&actions, 0, 1)
            posix_spawn_file_actions_adddup2(&actions, 0, 2)
        } else {
            posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
            for (channel, fd) in [(DeviceProtocol.Channel.output, Int32(1)), (DeviceProtocol.Channel.errors, 2)] {
                var ends: [Int32] = [-1, -1]
                guard pipe(&ends) == 0 else {
                    let failure = DeviceFailure.system()
                    for (_, fd) in ours { close(fd) }
                    throw failure
                }
                ours.append((channel, ends[0]))
                theirs.append(ends[1])
                posix_spawn_file_actions_adddup2(&actions, ends[1], fd)
            }
        }
        posix_spawn_file_actions_addchdir(&actions, folder)

        do { pid = try Self.spawn(program, &actions, terminal: terminal != nil) } catch {
            for (_, fd) in ours { close(fd) }
            master = -1
            throw error
        }
        Self.running.add(self)
        if !early.isEmpty { type(early) }

        readers = ours.map { channel, fd in
            Reader(fd) { [weak self] data in
                guard let self, let part = queue.sync(execute: { self.take(data) }) else { return }
                await output(channel, part)
            } onEnd: { [weak self] in
                guard let self else { return }
                queue.async { self.settle() }
            }
        }
        let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: queue)
        // Told of its end a moment before it can be collected: wait for it,
        // there is no second word.
        source.setEventHandler { [weak self] in self?.reap(0) }
        exitSource = source
        source.resume()
        // It may have ended before anyone listened.
        reap(WNOHANG)
        if let timeout {
            queue.asyncAfter(deadline: .now() + .milliseconds(timeout)) { [weak self] in
                guard let self, !isFinished else { return }
                killpg(pid, SIGKILL)
                finish("timeout")
            }
        }
    }

    static func checkFolder(_ path: String) throws {
        var isFolder: ObjCBool = false
        guard FileManager.default.fileExists(atPath: path, isDirectory: &isFolder), isFolder.boolValue else { throw DeviceFailure("ENOENT", "No such folder: \(path)") }
    }

    /// Starts a program in a session of its own.
    static func spawn(_ program: [String], _ actions: inout posix_spawn_file_actions_t?, terminal: Bool) throws -> pid_t {
        var attributes: posix_spawnattr_t?
        posix_spawnattr_init(&attributes)
        defer { posix_spawnattr_destroy(&attributes) }
        // Nothing of the app's own files and lines goes along.
        posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK))
        var signals = sigset_t()
        sigfillset(&signals)
        posix_spawnattr_setsigdefault(&attributes, &signals)
        sigemptyset(&signals)
        posix_spawnattr_setsigmask(&attributes, &signals)

        var argv: [UnsafeMutablePointer<CChar>?] = program.map { strdup($0) } + [nil]
        var envp: [UnsafeMutablePointer<CChar>?] = environment(terminal: terminal).map { strdup("\($0.key)=\($0.value)") } + [nil]
        defer { for text in argv + envp { free(text) } }
        var pid: pid_t = 0
        let problem = posix_spawn(&pid, program[0], &actions, &attributes, &argv, &envp)
        guard problem == 0 else { throw DeviceFailure.system(problem, program[0]) }
        return pid
    }

    /// The part of a piece that still goes out.
    private func take(_ data: Data) -> Data? {
        guard !isFinished else { return nil }
        guard let maxOutput, passed + data.count > maxOutput else {
            passed += data.count
            return data
        }
        // Read on all the same: the command must not block on it.
        result.truncated = true
        let room = maxOutput - passed
        passed = maxOutput
        return room > 0 ? data.prefix(room) : nil
    }

    private func reap(_ options: Int32) {
        guard exited == nil else { return }
        var status: Int32 = 0
        guard waitpid(pid, &status, options) == pid else { return }
        exited = status
        exitSource?.cancel()
        let signal = status & 0x7f
        if signal == 0 { result.code = (status >> 8) & 0xff } else { result.signal = Self.signalName(signal) }
        passedAtExit = passed
        settle()
        waitForRest(3, seen: -1)
    }

    /// Something left behind may hold the output open for good. A slow
    /// line is no such thing: what the command itself wrote last, at most
    /// a full pipe and a piece on its way for each output, still goes out.
    /// `seen`: how far the outputs were at the last look. Between two
    /// pieces, and after the last, nothing moves for a moment.
    private func waitForRest(_ seconds: Double, seen: Int) {
        queue.asyncAfter(deadline: .now() + seconds) { [weak self] in
            guard let self, !isFinished else { return }
            let steps = readers.reduce(0) { $0 + $1.steps }
            let isMoving = steps != seen || readers.contains(where: \.isDelivering)
            if isMoving, passed - passedAtExit <= readers.count * 2 * DeviceProtocol.piece { waitForRest(0.3, seen: steps) } else { finish("held-open") }
        }
    }

    private func settle() {
        if exited != nil, !isFinished, readers.allSatisfy(\.isDone) { finish(nil) }
    }

    private func finish(_ ended: String?) {
        isFinished = true
        Self.running.remove(self)
        result.ended = ended
        master = -1
        for reader in readers { reader.stop() }
        readers = []
        waiting?.resume(returning: result)
        waiting = nil
        if exited == nil {
            // Killed just now; collect it, or it stays as a zombie.
            let pid = pid
            exitSource?.cancel()
            DispatchQueue.global(qos: .utility).async { var status: Int32 = 0; waitpid(pid, &status, 0) }
        }
    }

    // MARK: Terminals

    private static func openTerminal(_ size: TerminalSize) throws -> ((fd: Int32, name: String), Int32) {
        let here = posix_openpt(O_RDWR | O_NOCTTY)
        guard here >= 0 else { throw DeviceFailure.system() }
        var name = [CChar](repeating: 0, count: 128)
        guard grantpt(here) == 0, unlockpt(here) == 0, ptsname_r(here, &name, name.count) == 0 else {
            defer { close(here) }
            throw DeviceFailure.system()
        }
        let path = name.withUnsafeBufferPointer { String(cString: $0.baseAddress!) }
        // Held until the command has it, or reading would see an end.
        let there = open(path, O_RDWR | O_NOCTTY | O_CLOEXEC)
        guard there >= 0 else {
            defer { close(here) }
            throw DeviceFailure.system()
        }
        setSize(here, size)
        return ((here, path), there)
    }

    private static func setSize(_ fd: Int32, _ size: TerminalSize) {
        var window = winsize(ws_row: UInt16(clamping: size.rows), ws_col: UInt16(clamping: size.cols), ws_xpixel: 0, ws_ypixel: 0)
        _ = ioctl(fd, TIOCSWINSZ, &window)
    }

    private static func signalName(_ number: Int32) -> String {
        [SIGHUP: "HUP", SIGINT: "INT", SIGQUIT: "QUIT", SIGABRT: "ABRT", SIGKILL: "KILL", SIGSEGV: "SEGV", SIGPIPE: "PIPE", SIGTERM: "TERM", SIGBUS: "BUS", SIGILL: "ILL", SIGTRAP: "TRAP"][number] ?? "\(number)"
    }

    // MARK: All of them

    private static let running = Running()

    /// Before the app quits: what runs for agents goes with it.
    static func stopAll() {
        let groups = running.groups()
        guard !groups.isEmpty else { return }
        for pid in groups { killpg(pid, SIGTERM) }
        usleep(300_000)
        for pid in groups { killpg(pid, SIGKILL) }
    }

    private final class Running: @unchecked Sendable {
        private let lock = NSLock()
        private var all: [ObjectIdentifier: pid_t] = [:]
        func add(_ command: DeviceCommand) { lock.withLock { all[ObjectIdentifier(command)] = command.pid } }
        func remove(_ command: DeviceCommand) { lock.withLock { all[ObjectIdentifier(command)] = nil } }
        func groups() -> [pid_t] { lock.withLock { Array(all.values) } }
    }
}

/// Reads one end of a pipe or terminal and closes it.
nonisolated private final class Reader: @unchecked Sendable {
    private let lock = NSLock()
    private let source: any DispatchSourceRead
    private var done = false
    private var delivering = false
    private var count = 0
    var isDone: Bool { lock.withLock { done } }
    /// A piece was read and is not yet on its way.
    var isDelivering: Bool { lock.withLock { delivering } }
    /// Grows with every piece that is read and every one that is on its way.
    var steps: Int { lock.withLock { count } }

    init(_ fd: Int32, onData: @escaping @Sendable (Data) async -> Void, onEnd: @escaping @Sendable () -> Void) {
        source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: DispatchQueue(label: "ai.somora.command.output"))
        source.setEventHandler { [self] in
            var data = Data(count: DeviceProtocol.piece)
            let length = data.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
            if length < 0, errno == EINTR || errno == EAGAIN { return }
            // A terminal ends with an error when its last user is gone.
            guard length > 0 else {
                stop()
                onEnd()
                return
            }
            let piece = data.prefix(length)
            source.suspend()
            lock.withLock {
                delivering = true
                count += 1
            }
            Task {
                await onData(piece)
                lock.withLock {
                    delivering = false
                    count += 1
                }
                source.resume()
            }
        }
        source.setCancelHandler { close(fd) }
        source.resume()
    }

    func stop() {
        let first = lock.withLock { defer { done = true }; return !done }
        if first { source.cancel() }
    }
}
