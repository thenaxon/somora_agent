import Foundation

/// Whether commands may come over the way to this server: encrypted, or
/// not leaving this Mac. In an open network anyone could pretend to be
/// the server. The server checks the same from its side.
nonisolated enum PrivateLine {
    static func leads(to server: URL) -> Bool { way(to: server) != nil }

    /// Where to connect for this server, or nil. Without https it names
    /// the very address that was checked: asked again, a name could lead
    /// somewhere else.
    static func way(to server: URL) -> URL? {
        if server.scheme?.lowercased() == "https" { return server }
        guard let host = server.host(), var parts = URLComponents(url: server, resolvingAgainstBaseURL: false) else { return nil }
        // Tailscale's addresses count only while the way there is its own
        // network; otherwise they would go out to the open one.
        guard let address = addresses(of: host).first(where: { isLoopback($0) || isTailscale($0) && isTailscale(source(to: $0) ?? "") }) else { return nil }
        parts.host = address.contains(":") ? "[\(address)]" : address
        return parts.url
    }

    static func isLoopback(_ address: String) -> Bool { address.hasPrefix("127.") || address == "::1" }

    static func isTailscale(_ address: String) -> Bool {
        if address.lowercased().hasPrefix("fd7a:115c:a1e0:") { return true }
        let parts = address.split(separator: ".").compactMap { Int($0) }
        return parts.count == 4 && parts[0] == 100 && (64...127).contains(parts[1])
    }

    private static func text(_ address: UnsafePointer<sockaddr>) -> String? {
        var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        guard getnameinfo(address, socklen_t(address.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { return nil }
        return host.withUnsafeBufferPointer { String(cString: $0.baseAddress!) }
    }

    static func addresses(of host: String) -> [String] {
        var hints = addrinfo(), list: UnsafeMutablePointer<addrinfo>?
        hints.ai_socktype = SOCK_STREAM
        guard getaddrinfo(host.trimmingCharacters(in: ["[", "]"]), nil, &hints, &list) == 0 else { return [] }
        defer { freeaddrinfo(list) }
        return sequence(first: list, next: { $0?.pointee.ai_next }).prefix { $0 != nil }.compactMap { $0?.pointee.ai_addr.flatMap { text($0) } }
    }

    /// This Mac's own address on the way to another one.
    static func source(to address: String) -> String? {
        var hints = addrinfo(), list: UnsafeMutablePointer<addrinfo>?
        hints.ai_flags = AI_NUMERICHOST
        hints.ai_socktype = SOCK_DGRAM
        guard getaddrinfo(address, "9", &hints, &list) == 0, let there = list else { return nil }
        defer { freeaddrinfo(list) }
        // Nothing is sent: this only looks the way up.
        let fd = socket(there.pointee.ai_family, SOCK_DGRAM, 0)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        guard connect(fd, there.pointee.ai_addr, there.pointee.ai_addrlen) == 0 else { return nil }
        var own = sockaddr_storage(), size = socklen_t(MemoryLayout<sockaddr_storage>.size)
        return withUnsafeMutablePointer(to: &own) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &size) == 0 ? text($0) : nil }
        }
    }
}
