import Foundation

/// A window that was open, to bring it back.
struct SavedWindow: Codable {
    var view: SingleView
    var frame: String
    var keepOnTop: Bool
}

/// What the app remembers between starts. The key is in a file of its own (KeyStore).
enum Preferences {
    private static var defaults: UserDefaults { .standard }

    static var server: URL? {
        get { defaults.string(forKey: "server").flatMap { URL(string: $0) } }
        set { defaults.set(newValue?.absoluteString, forKey: "server") }
    }

    /// The windows open on a server. Each server has its own list: names
    /// and paths of one mean nothing on another.
    static func windows(on server: URL) -> [SavedWindow] {
        defaults.data(forKey: "windows \(server.absoluteString)").flatMap { try? JSONDecoder().decode([SavedWindow].self, from: $0) } ?? []
    }

    static func setWindows(_ windows: [SavedWindow], on server: URL) {
        defaults.set(try? JSONEncoder().encode(windows), forKey: "windows \(server.absoluteString)")
    }

    /// The web client's display settings, for windows with a store of
    /// their own (see WebWindow).
    static var display: [String: String] {
        get { defaults.dictionary(forKey: "display") as? [String: String] ?? [:] }
        set { defaults.set(newValue, forKey: "display") }
    }
}
