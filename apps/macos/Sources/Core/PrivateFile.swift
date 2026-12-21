import Foundation

/// A small JSON file only its owner can read (0600), as the server keeps
/// its own secrets.
nonisolated struct PrivateFile<Content: Codable & Sendable>: Sendable {
    let url: URL

    func read() -> Content? {
        (try? Data(contentsOf: url)).flatMap { try? JSONDecoder().decode(Content.self, from: $0) }
    }

    func write(_ content: Content) throws {
        let folder = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        // Never readable by others, not even for a moment: made with its
        // rights, then put in place.
        let new = folder.appending(path: ".\(url.lastPathComponent).\(UUID().uuidString)")
        guard FileManager.default.createFile(atPath: new.path, contents: try JSONEncoder().encode(content), attributes: [.posixPermissions: 0o600]) else { throw CocoaError(.fileWriteUnknown) }
        guard rename(new.path, url.path) == 0 else {
            let code = errno
            try? FileManager.default.removeItem(at: new)
            throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
        }
    }
}
