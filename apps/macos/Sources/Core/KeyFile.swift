import Foundation

/// Login keys by server, in a file only its owner can read.
nonisolated struct KeyFile: Sendable {
    private let file: PrivateFile<[String: String]>

    init(url: URL) { file = PrivateFile(url: url) }
    var url: URL { file.url }

    func key(for server: URL) -> String? { file.read()?[server.absoluteString] }

    /// Stores the key; nil removes it.
    func set(_ key: String?, for server: URL) throws {
        var keys = file.read() ?? [:]
        keys[server.absoluteString] = key
        try file.write(keys)
    }
}
