import Foundation

/// Connects this terminal with one on the server and keeps it connected.
@MainActor
final class RemoteTerminal: NSObject, URLSessionWebSocketDelegate {
    private let access: TerminalAccess
    private var session: URLSession!
    private var socket: URLSessionWebSocketTask?
    private var isOpen = false
    private var hadRoom = false
    private var attempt = 0
    private var lastSign = Date.now
    private var before = termios()
    private var sources: [any DispatchSourceProtocol] = []

    /// The server pings every 25 seconds.
    private static let silence: TimeInterval = 60

    init(_ access: TerminalAccess) {
        self.access = access
        super.init()
        session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: .main)
    }

    func run() {
        tcgetattr(STDIN_FILENO, &before)
        var raw = before
        cfmakeraw(&raw)
        tcsetattr(STDIN_FILENO, TCSANOW, &raw)
        // Clear what the shell printed on the way here, and name the window.
        show("\u{1b}[H\u{1b}[2J\u{1b}[3J\u{1b}]0;\(access.title.filter { !$0.isNewline && $0 != "\u{7}" && $0 != "\u{1b}" })\u{7}")

        let keys = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
        keys.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.readKeys() } }
        signal(SIGWINCH, SIG_IGN)
        let size = DispatchSource.makeSignalSource(signal: SIGWINCH, queue: .main)
        size.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.sendSize() } }
        let clock = DispatchSource.makeTimerSource(queue: .main)
        clock.schedule(deadline: .now() + 10, repeating: 10)
        clock.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.checkSilence() } }
        for name in [SIGHUP, SIGTERM] {
            signal(name, SIG_IGN)
            let stop = DispatchSource.makeSignalSource(signal: name, queue: .main)
            stop.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.finish(nil) } }
            sources.append(stop)
        }
        sources += [keys, size, clock]
        for source in sources { source.activate() }
        connect()
    }

    // MARK: Connection

    private func connect() {
        var request = URLRequest(url: access.attachURL)
        request.timeoutInterval = 20
        if let key = access.key { request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 64 * 1024 * 1024
        self.socket = socket
        lastSign = .now
        socket.resume()
        receive(from: socket)
    }

    private func receive(from socket: URLSessionWebSocketTask) {
        Task {
            while let message = try? await socket.receive() {
                guard socket === self.socket else { return }
                lastSign = .now
                switch message {
                case .data(let data): write(data)
                case .string(let text): control(text)
                @unknown default: break
                }
            }
        }
    }

    private func control(_ text: String) {
        struct Message: Decodable { var type: String, fixedCols: Int?, fixedRows: Int? }
        guard let message = try? JSONDecoder().decode(Message.self, from: Data(text.utf8)) else { return }
        switch message.type {
        case "ping": send(["type": "pong"])
        case "attached":
            // A session somora created has a least size: the window gets
            // that much room once, and from there the session follows it.
            guard !hadRoom, let cols = message.fixedCols, let rows = message.fixedRows, (20...1000).contains(cols), (5...1000).contains(rows) else { return }
            hadRoom = true
            let now = windowSize()
            if now.cols < cols || now.rows < rows { show("\u{1b}[8;\(max(rows, now.rows));\(max(cols, now.cols))t") }
        default: break
        }
    }

    private func send(_ message: [String: Any]) {
        guard let socket, let data = try? JSONSerialization.data(withJSONObject: message) else { return }
        socket.send(.string(String(decoding: data, as: UTF8.self))) { _ in }
    }

    private func windowSize() -> (cols: Int, rows: Int) {
        var size = winsize()
        return ioctl(STDOUT_FILENO, TIOCGWINSZ, &size) == 0 ? (Int(size.ws_col), Int(size.ws_row)) : (0, 0)
    }

    private func sendSize() {
        let size = windowSize()
        guard isOpen, size.cols > 0 else { return }
        send(["type": "resize", "cols": size.cols, "rows": size.rows])
    }

    private func readKeys() {
        var buffer = [UInt8](repeating: 0, count: 64 * 1024)
        let count = read(STDIN_FILENO, &buffer, buffer.count)
        guard count > 0 else { return finish(nil) }
        if isOpen, let socket {
            socket.send(.data(Data(buffer[..<count]))) { _ in }
        } else if buffer[..<count].contains(where: { $0 == 3 || $0 == 4 }) {
            finish(nil)  // Control-C or Control-D while there is no connection
        }
    }

    private func checkSilence() {
        if isOpen, Date.now.timeIntervalSince(lastSign) > Self.silence { lost() }
    }

    nonisolated func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        MainActor.assumeIsolated {
            guard webSocketTask === socket else { return }
            if attempt > 0 { show("\u{1b}[H\u{1b}[2J") }
            isOpen = true
            attempt = 0
            sendSize()
        }
    }

    nonisolated func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        MainActor.assumeIsolated {
            guard webSocketTask === socket else { return }
            let text = reason.map { String(decoding: $0, as: UTF8.self) } ?? ""
            if let end = TerminalEnd.final(closeCode: closeCode.rawValue, reason: text) { finish(end) } else { lost() }
        }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        MainActor.assumeIsolated {
            guard task === socket else { return }
            if let code = (task.response as? HTTPURLResponse)?.statusCode, code == 401 || code == 429 {
                return finish("The server does not accept the key. Open the terminal again from the somora app.")
            }
            lost()
        }
    }

    private func lost() {
        socket?.cancel()
        socket = nil
        isOpen = false
        attempt += 1
        if attempt == 1 {
            leaveFullScreen()
            show("\r\n[somora: connection lost, connecting again. Control-C ends.]\r\n")
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + TerminalEnd.retryDelay(attempt: attempt)) { MainActor.assumeIsolated { self.connect() } }
    }

    // MARK: Screen

    private func show(_ text: String) { write(Data(text.utf8)) }

    private func write(_ data: Data) {
        data.withUnsafeBytes { bytes in
            var offset = 0
            while offset < bytes.count {
                let count = Foundation.write(STDOUT_FILENO, bytes.baseAddress! + offset, bytes.count - offset)
                if count > 0 { offset += count } else if errno != EINTR, errno != EAGAIN { return } else { usleep(1000) }
            }
        }
    }

    /// A program that was cut off leaves its modes behind: the second
    /// screen, mouse reports, bracketed paste, a hidden cursor.
    private func leaveFullScreen() { show("\u{1b}[?1049l\u{1b}[?1000;1002;1003;1006;2004l\u{1b}[?1l\u{1b}>\u{1b}[?25h\u{1b}[0m") }

    private func finish(_ message: String?) {
        socket?.cancel(with: .normalClosure, reason: nil)
        leaveFullScreen()
        tcsetattr(STDIN_FILENO, TCSANOW, &before)
        if let message, !message.isEmpty { print("somora: \(message)") }
        exit(message?.isEmpty == false ? 1 : 0)
    }
}
