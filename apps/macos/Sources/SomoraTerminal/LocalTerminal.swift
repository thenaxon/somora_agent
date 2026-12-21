import Foundation

/// Opens a tmux session that is on this very Mac, without the way over
/// the server. tmux has the terminal; this keeps the session's size in
/// step with the window, as the server does for the others.
@MainActor
final class LocalTerminal {
    private let name: String
    private let title: String
    private let program: String
    private var child: pid_t = 0
    private var sources: [any DispatchSourceProtocol] = []
    private var fitting: Task<Void, Never>?

    /// What an agent's session has at least (src/tmux/window-size.ts in somora).
    private static let least = (cols: 160, rows: 45)

    /// nil when there is no such session here.
    init?(_ access: TerminalAccess) {
        guard access.isHere == true, let name = access.tmux, let program = DeviceTmux.program else { return nil }
        self.name = name
        self.program = program
        title = access.title
        guard tmux("has-session", "-t", "=\(name)") != nil else { return nil }
    }

    func run() {
        FileHandle.standardOutput.write(Data("\u{1b}[H\u{1b}[2J\u{1b}[3J\u{1b}]0;\(title.filter { !$0.isNewline && $0 != "\u{7}" && $0 != "\u{1b}" })\u{7}".utf8))
        let now = windowSize()
        if now.cols < Self.least.cols || now.rows < Self.least.rows + 1 {
            // Once as much room as the session has at least.
            FileHandle.standardOutput.write(Data("\u{1b}[8;\(max(now.rows, Self.least.rows + 1));\(max(now.cols, Self.least.cols))t".utf8))
        }
        // Keys are tmux's; this one only goes when tmux does.
        for number in [SIGINT, SIGQUIT, SIGTSTP, SIGWINCH, SIGHUP, SIGTERM] { signal(number, SIG_IGN) }
        listen(SIGWINCH) { $0.fit(after: [0.15]) }
        for number in [SIGHUP, SIGTERM] { listen(number) { $0.finish(0) } }

        var attributes: posix_spawnattr_t?
        posix_spawnattr_init(&attributes)
        var signals = sigset_t()
        sigfillset(&signals)
        posix_spawnattr_setsigdefault(&attributes, &signals)
        posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETSIGDEF))
        var argv: [UnsafeMutablePointer<CChar>?] = [program, "-u", "attach-session", "-d", "-f", "ignore-size", "-t", "=\(name)"].map { strdup($0) } + [nil]
        let problem = posix_spawn(&child, program, nil, &attributes, &argv, environ)
        guard problem == 0 else {
            print("somora: tmux could not be started: \(String(cString: strerror(problem)))")
            exit(1)
        }
        let end = DispatchSource.makeProcessSource(identifier: child, eventMask: .exit, queue: .main)
        end.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.ended(0) } }
        end.activate()
        sources.append(end)
        ended(WNOHANG)
        // Again a little later: a viewer this one took the session from
        // gives it back its old size on leaving.
        fit(after: [0.1, 1, 2])
    }

    private func listen(_ number: Int32, _ then: @escaping @MainActor (LocalTerminal) -> Void) {
        let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
        source.setEventHandler { [weak self] in MainActor.assumeIsolated { if let self { then(self) } } }
        source.activate()
        sources.append(source)
    }

    private func ended(_ options: Int32) {
        var status: Int32 = 0
        guard waitpid(child, &status, options) == child else { return }
        finish((status & 0x7f) == 0 ? (status >> 8) & 0xff : 1)
    }

    private func finish(_ code: Int32) {
        fitting?.cancel()
        // Back to the agent's size, unless another viewer has it now.
        if tmux("list-clients", "-t", "=\(name)")?.isEmpty == true { resize(Self.least.cols, Self.least.rows) }
        exit(code)
    }

    private func fit(after times: [Double]) {
        fitting?.cancel()
        fitting = Task { [weak self] in
            for time in times {
                try? await Task.sleep(for: .seconds(time))
                guard !Task.isCancelled, let self else { return }
                let size = windowSize()
                guard size.cols > 0 else { return }
                let status = tmux("display-message", "-p", "-t", "=\(name):", "#{status}") ?? "on"
                let lines = status == "off" ? 0 : Int(status) ?? 1
                resize(max(Self.least.cols, size.cols), max(Self.least.rows, size.rows - lines))
            }
        }
    }

    private func resize(_ cols: Int, _ rows: Int) {
        for window in (tmux("list-windows", "-t", "=\(name)", "-F", "#{window_id}") ?? "").split(separator: "\n") {
            _ = tmux("resize-window", "-t", String(window), "-x", String(cols), "-y", String(rows))
        }
    }

    private func windowSize() -> (cols: Int, rows: Int) {
        var size = winsize()
        return ioctl(STDOUT_FILENO, TIOCGWINSZ, &size) == 0 ? (Int(size.ws_col), Int(size.ws_row)) : (0, 0)
    }

    /// What tmux answers; nil when it says no.
    private func tmux(_ arguments: String...) -> String? {
        let process = Process(), out = Pipe()
        process.executableURL = URL(filePath: program)
        process.arguments = arguments
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = out
        process.standardError = FileHandle.nullDevice
        guard (try? process.run()) != nil else { return nil }
        let text = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        process.waitUntilExit()
        return process.terminationStatus == 0 ? text.trimmingCharacters(in: .whitespacesAndNewlines) : nil
    }
}
