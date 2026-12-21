import Foundation

/// The server's login key, in a file only the user can read.
///
/// Not the keychain: without a developer account macOS ties an entry there
/// to the very build that made it and asks for the Mac's password after
/// every new version.
enum KeyStore {
    private static let file = KeyFile(url: .applicationSupportDirectory.appending(path: "\(Bundle.main.bundleIdentifier ?? "ai.somora.mac")/keys.json"))

    static func key(for server: URL) -> String? { file.key(for: server) }

    /// Stores the key; nil removes it.
    static func set(_ key: String?, for server: URL) throws { try file.set(key, for: server) }
}
