import Foundation

/// Commands that run on without anyone waiting for them, also when the
/// line breaks or the app quits. Each has a session of its own, so that
/// stopping one reaches everything it started.
nonisolated struct DeviceJobs: Sendable {
    /// What is known about each; a folder of the app.
    let records: URL
    /// Their output, for agents and the person to read.
    let output: URL

    struct Record: Codable, Equatable, Sendable {
        var id: String
        var command: String
        var agent: String
        var session: String?
        var started: Date
        var pid: Int32
        /// When that process began, or the number could be another's by now.
        var born: Int64
    }

    struct Files: Encodable, Equatable, Sendable {
        var outFile: String
        var errFile: String
    }
    struct Started: Encodable, Sendable {
        var pid: Int32
        var outFile: String
        var errFile: String
    }
    struct State: Encodable, Equatable, Sendable {
        var alive: Bool
        var exit_code: Int32?
    }
    /// A state as the server gets it. The clocks of two machines differ:
    /// it is told how long ago the end was, not when.
    struct Report: Encodable, Sendable {
        var alive: Bool
        var exit_code: Int32?
        var endedAgoMs: Int?
    }
    struct Tail: Encodable, Sendable {
        var truncated: Bool
        var outFile: String
        var errFile: String
    }

    func start(_ id: String, _ command: String, folder: String?, agent: String, session: String?, _ check: () throws -> Void = {}) throws -> Started {
        guard id.wholeMatch(of: /[A-Za-z0-9_-]{1,80}/) != nil else { throw DeviceFailure("bad-request", "Not a name for a background command.") }
        // Its output may be gone already, what is known about it is not.
        guard (try? record(id)) == nil else { throw DeviceFailure("bad-request", "There is a background command of this name already.") }
        for folder in [records, output] { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) }
        let files = files(id)
        var actions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&actions)
        defer { posix_spawn_file_actions_destroy(&actions) }
        posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
        for (number, file) in [(Int32(1), files.outFile), (2, files.errFile)] { posix_spawn_file_actions_addopen(&actions, number, file, O_WRONLY | O_CREAT | O_EXCL | O_APPEND, 0o600) }
        let folder = folder ?? NSHomeDirectory()
        try DeviceCommand.checkFolder(folder)
        posix_spawn_file_actions_addchdir(&actions, folder)
        // The shell around it writes down how it ended. Asked to stop, it
        // waits for the command, which is asked as well.
        let around = #"trap : TERM INT HUP; "$1" -l -c "$2"; code=$?; echo $code >"$0.part" && mv "$0.part" "$0""#
        // Last of all: until here macOS may have asked about the folder.
        try check()
        let pid = try DeviceCommand.spawn(["/bin/sh", "-c", around, path(id, "exit"), DeviceCommand.shell, command], &actions, terminal: false)
        Self.collect(pid)
        do {
            let record = Record(id: id, command: command, agent: agent, session: session, started: .now, pid: pid, born: Self.birth(of: pid) ?? 0)
            try JSONEncoder().encode(record).write(to: URL(filePath: path(id, "json")), options: .atomic)
        } catch {
            // Nobody could ever ask about it or stop it.
            killpg(pid, SIGKILL)
            throw error
        }
        return Started(pid: pid, outFile: files.outFile, errFile: files.errFile)
    }

    func command(of id: String) throws -> String { try record(id).command }

    func state(_ id: String) throws -> State {
        let record = try record(id)
        if let text = try? String(contentsOfFile: path(id, "exit"), encoding: .utf8), let code = Int32(text.trimmingCharacters(in: .whitespacesAndNewlines)) { return State(alive: false, exit_code: code) }
        return State(alive: Self.isAlive(record), exit_code: nil)
    }

    func report(_ id: String) throws -> Report {
        let state = try state(id)
        let written = state.exit_code == nil ? nil : try? FileManager.default.attributesOfItem(atPath: path(id, "exit"))[.modificationDate] as? Date
        return Report(alive: state.alive, exit_code: state.exit_code, endedAgoMs: written.map { max(0, Int(Date.now.timeIntervalSince($0) * 1000)) })
    }

    /// The end of both outputs, piece by piece.
    func tail(_ id: String, most: Int, _ pass: (UInt8, Data) async throws -> Void) async throws -> Tail {
        _ = try record(id)
        let files = files(id)
        var isCut = false
        for (channel, file) in [(DeviceProtocol.Channel.output, files.outFile), (DeviceProtocol.Channel.errors, files.errFile)] {
            // Agents may remove them when they are done with them.
            guard let handle = FileHandle(forReadingAtPath: file) else { continue }
            defer { try? handle.close() }
            let size = Int(try handle.seekToEnd()), from = max(0, size - max(0, most))
            isCut = isCut || from > 0
            try handle.seek(toOffset: UInt64(from))
            var left = size - from
            while left > 0, let piece = try handle.read(upToCount: min(left, DeviceProtocol.piece)), !piece.isEmpty {
                try await pass(channel, piece)
                left -= piece.count
            }
        }
        return Tail(truncated: isCut, outFile: files.outFile, errFile: files.errFile)
    }

    /// False when there is nothing left to signal.
    func signal(_ id: String, _ name: String) throws -> Bool {
        guard let number = ["TERM": SIGTERM, "KILL": SIGKILL, "INT": SIGINT, "HUP": SIGHUP][name] else { throw DeviceFailure("bad-request", "Not a signal: \(name)") }
        let record = try record(id)
        return Self.hasLeft(record) && killpg(record.pid, number) == 0
    }

    /// The person ends it. Its agent reads that in what came out, or it
    /// would just start it again.
    func stopForPerson(_ id: String, patience: Double = 5) async throws {
        let record = try record(id)
        guard try signal(id, "TERM") else { return }
        if let handle = FileHandle(forWritingAtPath: files(id).errFile) {
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: Data("\n[somora] The person at this Mac stopped this command.\n".utf8))
            try? handle.close()
        }
        // The command may be gone and something it started deaf to this.
        let end = Date.now.addingTimeInterval(patience)
        while Self.hasLeft(record) {
            if Date.now > end {
                killpg(record.pid, SIGKILL)
                return
            }
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    /// What still runs, oldest first, also when only something the command
    /// started is left of it. What has ended is put aside, so that
    /// this stays quick however many there were.
    func running() -> [Record] {
        let names = ((try? FileManager.default.contentsOfDirectory(atPath: records.path(percentEncoded: false))) ?? []).filter { $0.hasSuffix(".json") }
        let all = names.compactMap { try? record(String($0.dropLast(5))) }
        let living = all.filter(Self.hasLeft)
        for record in all where !living.contains(record) {
            try? FileManager.default.createDirectory(at: ended, withIntermediateDirectories: true)
            try? FileManager.default.moveItem(atPath: path(record.id, "json"), toPath: ended.appending(path: "\(record.id).json").path(percentEncoded: false))
        }
        return living.sorted { $0.started < $1.started }
    }

    // MARK: Files

    private var ended: URL { records.appending(path: "Ended", directoryHint: .isDirectory) }
    private func path(_ id: String, _ end: String) -> String { records.appending(path: "\(id).\(end)").path(percentEncoded: false) }
    private func files(_ id: String) -> Files {
        func name(_ end: String) -> String { output.appending(path: "\(id).\(end)").path(percentEncoded: false) }
        return Files(outFile: name("out"), errFile: name("err"))
    }

    private func record(_ id: String) throws -> Record {
        guard id.wholeMatch(of: /[A-Za-z0-9_-]{1,80}/) != nil,
              let data = FileManager.default.contents(atPath: path(id, "json")) ?? FileManager.default.contents(atPath: ended.appending(path: "\(id).json").path(percentEncoded: false)),
              let record = try? JSONDecoder().decode(Record.self, from: data)
        else { throw DeviceFailure("no-job", "No such background command.") }
        return record
    }

    // MARK: Processes

    private static func process(_ pid: pid_t) -> kinfo_proc? {
        var number: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid], info = kinfo_proc(), size = MemoryLayout<kinfo_proc>.stride
        guard sysctl(&number, 4, &info, &size, nil, 0) == 0, size > 0 else { return nil }
        return info
    }

    private static func birth(of pid: pid_t) -> Int64? {
        process(pid).map { Int64($0.kp_proc.p_starttime.tv_sec) * 1_000_000 + Int64($0.kp_proc.p_starttime.tv_usec) }
    }

    private static func isAlive(_ record: Record) -> Bool {
        guard let found = process(record.pid), found.kp_proc.p_stat != CChar(SZOMB) else { return false }
        return birth(of: record.pid) == record.born
    }

    /// The command or anything it started that stayed with it.
    private static func hasLeft(_ record: Record) -> Bool {
        if isAlive(record) { return true }
        // The number is not given away while the group lives. With another
        // process, or from before the Mac started, it is not this one.
        if let other = birth(of: record.pid), other != record.born { return false }
        guard record.born > startOfMac else { return false }
        return groupLives(record.pid)
    }

    private static func groupLives(_ group: pid_t) -> Bool {
        var number: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PGRP, group], size = 0
        guard sysctl(&number, 4, nil, &size, nil, 0) == 0, size > 0 else { return false }
        // Room for some that come in between.
        var found = [kinfo_proc](repeating: kinfo_proc(), count: size / MemoryLayout<kinfo_proc>.stride + 16)
        size = found.count * MemoryLayout<kinfo_proc>.stride
        guard sysctl(&number, 4, &found, &size, nil, 0) == 0 else { return false }
        return found.prefix(size / MemoryLayout<kinfo_proc>.stride).contains { $0.kp_proc.p_stat != CChar(SZOMB) }
    }

    private static var startOfMac: Int64 {
        var time = timeval(), size = MemoryLayout<timeval>.stride
        guard sysctlbyname("kern.boottime", &time, &size, nil, 0) == 0 else { return .max }
        return Int64(time.tv_sec) * 1_000_000 + Int64(time.tv_usec)
    }

    private static let queue = DispatchQueue(label: "ai.somora.jobs")

    /// While the app is its parent, an ended one stays as a zombie until
    /// it is collected.
    private static func collect(_ pid: pid_t) {
        let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: queue)
        // Held by its own handler until then. Told of its end a moment
        // before it can be collected: wait for it, there is no second word.
        source.setEventHandler {
            var status: Int32 = 0
            waitpid(pid, &status, 0)
            source.cancel()
        }
        source.resume()
        queue.async {
            var status: Int32 = 0
            if waitpid(pid, &status, WNOHANG) != 0 { source.cancel() }
        }
    }
}

/// tmux on this Mac, for the sessions agents keep here.
nonisolated enum DeviceTmux {
    struct Session: Identifiable, Equatable, Sendable {
        var name: String
        var agent: String
        var id: String { name }
    }

    static var program: String? { ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", "\(NSHomeDirectory())/.local/bin"].map { "\($0)/tmux" }.first { access($0, X_OK) == 0 } }

    /// The sessions agents started, as somora marks them. The person's own
    /// are not among them.
    static func sessions() async -> [Session] {
        guard let program else { return [] }
        let text = await output(program, ["list-sessions", "-F", "#{session_name}\t#{@somora}"])
        return parse(text)
    }

    static func parse(_ text: String) -> [Session] {
        text.split(separator: "\n").compactMap { line in
            let parts = line.split(separator: "\t", omittingEmptySubsequences: false)
            return parts.count == 2 && !parts[0].isEmpty && !parts[1].isEmpty ? Session(name: String(parts[0]), agent: String(parts[1])) : nil
        }
    }

    static func end(_ session: Session) async {
        guard let program else { return }
        _ = await output(program, ["kill-session", "-t", "=\(session.name)"])
    }

    private actor Text {
        var data = Data()
        func add(_ piece: Data) { data.append(piece) }
    }

    private static func output(_ program: String, _ arguments: [String]) async -> String {
        let text = Text()
        _ = try? await DeviceCommand(program, ["-u"] + arguments, folder: "/", timeout: 5_000).run { channel, data in if channel == DeviceProtocol.Channel.output { await text.add(data) } }
        return String(decoding: await text.data, as: UTF8.self)
    }
}
