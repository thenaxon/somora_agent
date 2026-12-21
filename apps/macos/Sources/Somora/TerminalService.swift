import AppKit

/// Opens terminals of the server in the Mac's Terminal. The helper in the
/// app bundle runs there and connects; it gets address and key from here.
final class TerminalService {
    private var tickets = TicketBook()
    private var listener: (any DispatchSourceRead)?
    private let folder: URL

    init() {
        folder = URL.applicationSupportDirectory.appending(path: Bundle.main.bundleIdentifier ?? "ai.somora.mac", directoryHint: .isDirectory)
    }

    private var socketPath: String { folder.appending(path: "terminal.sock").path(percentEncoded: false) }

    /// Only this user can reach the socket; every ticket works once.
    func start() throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path(percentEncoded: false))
        listener = try HandoverSocket.listen(at: socketPath) { [weak self] ticket in
            DispatchQueue.main.sync { MainActor.assumeIsolated { self?.tickets.redeem(ticket) } }
        }
    }

    func open(_ access: TerminalAccess) async -> Bool {
        guard listener != nil else { return false }
        let helper = Bundle.main.bundleURL.appending(path: "Contents/Helpers/somora-terminal").path(percentEncoded: false)
        let ticket = tickets.issue(access)
        func quoted(_ text: String) -> String { "'" + text.replacingOccurrences(of: "'", with: "'\\''") + "'" }
        do {
            // A `.command` file needs no Automation permission, unlike
            // telling Terminal what to do. It removes itself first.
            let file = folder.appending(path: "somora-\(UUID().uuidString.prefix(8)).command")
            // In the environment, because Terminal puts arguments in the title.
            let script = "#!/bin/zsh\nrm -f -- \"$0\"\nSOMORA_SOCKET=\(quoted(socketPath)) SOMORA_TICKET=\(ticket) exec \(quoted(helper))\n"
            try script.write(to: file, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: file.path(percentEncoded: false))
            let terminal = URL(filePath: "/System/Applications/Utilities/Terminal.app")
            _ = try await NSWorkspace.shared.open([file], withApplicationAt: terminal, configuration: .init())
            return true
        } catch {
            log.error("terminal did not open: \(error.localizedDescription, privacy: .public)")
            return false
        }
    }
}

/// The listening side of the socket.
nonisolated private enum HandoverSocket {
    static func listen(at path: String, redeem: @escaping @Sendable (String) -> TerminalAccess?) throws -> any DispatchSourceRead {
        func failure() -> NSError { NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        unlink(path)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw failure() }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8CString)
        guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { close(fd); errno = ENAMETOOLONG; throw failure() }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes.map { UInt8(bitPattern: $0) }) }
        let bound = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        guard bound == 0, chmod(path, 0o600) == 0, Darwin.listen(fd, 8) == 0 else { let error = failure(); close(fd); throw error }
        let queue = DispatchQueue(label: "ai.somora.mac.terminal")
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler {
            let client = accept(fd, nil, nil)
            guard client >= 0 else { return }
            defer { close(client) }
            var user = uid_t(), group = gid_t()
            guard getpeereid(client, &user, &group) == 0, user == getuid() else { return }
            var wait = timeval(tv_sec: 2, tv_usec: 0), on: Int32 = 1
            setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
            setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
            var buffer = [UInt8](repeating: 0, count: 64)
            let count = read(client, &buffer, buffer.count)
            guard count > 0 else { return }
            let ticket = String(decoding: buffer[..<count], as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            guard let access = redeem(ticket), let answer = try? JSONEncoder().encode(access) else { return }
            _ = answer.withUnsafeBytes { write(client, $0.baseAddress, $0.count) }
        }
        source.setCancelHandler { close(fd); unlink(path) }
        source.resume()
        return source
    }
}
