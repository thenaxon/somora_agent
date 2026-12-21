import Foundation

enum Handover {
    /// Trades the ticket for the server's address and key.
    static func ask(socket path: String, ticket: String) -> TerminalAccess? {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8CString)
        guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { return nil }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes.map { UInt8(bitPattern: $0) }) }
        let connected = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        guard connected == 0 else { return nil }
        _ = Array((ticket + "\n").utf8).withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
        var answer = Data(), buffer = [UInt8](repeating: 0, count: 4096)
        while case let count = read(fd, &buffer, buffer.count), count > 0 { answer.append(contentsOf: buffer[..<count]) }
        return try? JSONDecoder().decode(TerminalAccess.self, from: answer)
    }
}
