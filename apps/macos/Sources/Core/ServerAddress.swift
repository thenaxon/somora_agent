import Foundation

/// What a person types or pastes to name their server: an address, a bare
/// host, or the link from `somora key link`, which carries the key.
nonisolated struct ServerAddress: Equatable, Sendable {
    static let defaultPort = 18737

    /// Scheme, host and port only.
    let url: URL
    let key: String?

    init?(_ text: String) {
        let typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !typed.isEmpty else { return nil }
        let hasScheme = typed.contains("://")
        guard let given = URLComponents(string: hasScheme ? typed : "http://\(typed)"),
              let scheme = given.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = given.host, !host.isEmpty
        else { return nil }
        var base = URLComponents()
        base.scheme = scheme
        base.host = host
        // A bare host means a somora server on its usual port; a full
        // address means what it says.
        base.port = given.port ?? (hasScheme ? nil : Self.defaultPort)
        guard let url = base.url else { return nil }
        self.url = url
        key = given.fragment.flatMap { fragment in
            URLComponents(string: "?\(fragment)")?.queryItems?.first { $0.name == "key" }?.value
        }.flatMap { $0.isEmpty ? nil : $0 }
    }

    /// Whether an address belongs to this server.
    static func isSame(_ url: URL, as server: URL) -> Bool {
        url.scheme?.lowercased() == server.scheme?.lowercased()
            && url.host()?.lowercased() == server.host()?.lowercased()
            && port(of: url) == port(of: server)
    }

    private static func port(of url: URL) -> Int {
        url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80)
    }
}
