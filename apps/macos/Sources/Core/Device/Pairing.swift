import CryptoKit
import Foundation
import SystemConfiguration

/// This Mac as an agent's machine on one server. What agents may do
/// stands here and not on the server.
nonisolated struct Pairing: Codable, Equatable, Sendable {
    var id: String
    /// Opens the line to the server, nothing else.
    var secret: String
    var name: String
    var allows: Allows
    var isPaused = false
    /// With files and commands: agents also see and use windows. A field
    /// of its own, so that an older app still reads the file.
    var screen = false
}

extension Pairing {
    /// What the server is told: the screen counts only on top of commands.
    nonisolated var allowsScreen: Bool { screen && allows == .filesAndCommands }

    private enum Key: String, CodingKey { case id, secret, name, allows, isPaused, screen }

    /// A file from before the screen has none.
    nonisolated init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: Key.self)
        id = try box.decode(String.self, forKey: .id)
        secret = try box.decode(String.self, forKey: .secret)
        name = try box.decode(String.self, forKey: .name)
        allows = try box.decode(Allows.self, forKey: .allows)
        isPaused = try box.decode(Bool.self, forKey: .isPaused)
        screen = try box.decodeIfPresent(Bool.self, forKey: .screen) ?? false
    }
}

nonisolated struct PairingFile: Sendable {
    private let file: PrivateFile<[String: Pairing]>

    init(url: URL) { file = PrivateFile(url: url) }

    func pairing(with server: URL) -> Pairing? { file.read()?[server.absoluteString] }

    func set(_ pairing: Pairing?, with server: URL) throws {
        var all = file.read() ?? [:]
        all[server.absoluteString] = pairing
        try file.write(all)
    }
}

nonisolated enum ThisMac {
    /// What tells this Mac from others, the same on every server. The
    /// hardware number itself stays here.
    static func mark(_ hardwareNumber: String) -> String {
        SHA256.hash(data: Data("somora-machine:\(hardwareNumber.trimmingCharacters(in: .whitespacesAndNewlines).uppercased())".utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// As in System Settings, "Ada's MacBook Pro".
    static var computerName: String { SCDynamicStoreCopyComputerName(nil, nil) as String? ?? "" }

    /// A name agents can use, from what the Mac is called.
    static func suggestedName(_ computerName: String) -> String {
        let plain = computerName.lowercased().folding(options: .diacriticInsensitive, locale: nil).map { $0.isASCII && ($0.isLetter || $0.isNumber) ? $0 : "-" }
        let name = String(plain).split(separator: "-").joined(separator: "-")
        // The kind of Mac alone, without whose it is.
        for kind in ["macbook", "mac-studio", "mac-mini", "mac-pro", "imac"] where name.contains(kind) || name.contains(kind.replacing("-", with: "")) { return kind }
        return name.isEmpty ? "mac" : name
    }

    static func isName(_ text: String) -> Bool { text.wholeMatch(of: /[A-Za-z0-9_-]+/) != nil }
}
