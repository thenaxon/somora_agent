import Foundation

/// What agents may do on this Mac.
nonisolated enum Allows: String, Codable, CaseIterable, Sendable {
    case nothing
    case files
    case filesAndCommands = "files and commands"
}

/// What goes over the line to the server. The other side is
/// `src/clients/protocol.ts` in the somora repository.
///
/// Text messages are JSON, `t` names the kind. Binary ones carry data:
/// four bytes operation number (big endian), one byte channel, the data.
nonisolated enum DeviceProtocol {
    static let version = 1
    /// Larger data goes in pieces, so that a download does not hold up a terminal.
    static let piece = 64 * 1024

    enum Channel {
        static let input: UInt8 = 0
        static let output: UInt8 = 1
        static let errors: UInt8 = 2
    }

    static func frame(_ id: UInt32, _ channel: UInt8, _ data: Data) -> Data {
        var out = Data(capacity: data.count + 5)
        withUnsafeBytes(of: id.bigEndian) { out.append(contentsOf: $0) }
        out.append(channel)
        out.append(data)
        return out
    }

    static func parse(_ frame: Data) -> (id: UInt32, channel: UInt8, data: Data)? {
        guard frame.count >= 5 else { return nil }
        let head = [UInt8](frame.prefix(5))
        return (head.prefix(4).reduce(0) { $0 << 8 | UInt32($1) }, head[4], frame.dropFirst(5))
    }
}

nonisolated struct TerminalSize: Codable, Equatable, Sendable {
    var cols: Int
    var rows: Int
}

/// One operation, as an agent asked for it.
nonisolated struct DeviceRequest: Decodable, Sendable {
    var id: UInt32
    var op: String
    var agent: String
    var session: String?
    var path: String?
    /// For `write`: create, replace or append.
    var mode: String?
    var permissions: Int?
    var command: String?
    var cwd: String?
    var timeoutMs: Int?
    var maxOutput: Int?
    var terminal: TerminalSize?
    var pattern: String?
    var limit: Int?
    var include: String?
    var caseInsensitive: Bool?
    var context: Int?
    var filesOnly: Bool?
    /// The name of a background command.
    var job: String?
    /// For `job-kill`: TERM, KILL, INT or HUP.
    var signal: String?
    /// For `screen`: windows or look.
    var action: String?
    /// For `screen`: the window's number, as `windows` gave it.
    var window: Int?
    /// For `screen` look: whether a picture is wanted, and its longest side
    /// in points (0: as it is).
    var picture: Bool?
    var maxEdge: Int?
    /// For `screen` look: only elements with this text.
    var find: String?
    /// For `screen` windows: only those of programs with this in the name;
    /// for open: the program, by name or bundle id.
    var app: String?
    /// For `screen` open: a file to open, or a web address.
    var file: String?
    var url: String?
    /// For `screen` open, act and release: the turn the server says runs
    /// in the session now. Control of the screen belongs to it.
    var turn: String?
    /// For `screen` act: the hand and what it needs.
    var verb: String?
    var element: String?
    var x: Double?
    var y: Double?
    var to: String?
    var toX: Double?
    var toY: Double?
    var text: String?
    var value: String?
    var keys: String?
    var direction: String?
    var amount: Int?
    var menu: [String]?
    var front: Bool?
    /// A release: the server says the turn is over.
    var ended: Bool?
}

nonisolated enum ServerMessage: Decodable, Sendable {
    case welcome(name: String)
    case name(String)
    case open(DeviceRequest)
    /// All input has come.
    case end(UInt32)
    case resize(UInt32, TerminalSize)
    case cancel(UInt32)
    /// From a newer server.
    case unknown

    private enum Key: String, CodingKey { case t, id, name }

    init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: Key.self)
        switch try box.decode(String.self, forKey: .t) {
        case "welcome": self = .welcome(name: try box.decode(String.self, forKey: .name))
        case "name": self = .name(try box.decode(String.self, forKey: .name))
        case "open": self = .open(try DeviceRequest(from: decoder))
        case "end": self = .end(try box.decode(UInt32.self, forKey: .id))
        case "resize": self = .resize(try box.decode(UInt32.self, forKey: .id), try TerminalSize(from: decoder))
        case "cancel": self = .cancel(try box.decode(UInt32.self, forKey: .id))
        default: self = .unknown
        }
    }
}

/// The first message: who this is.
nonisolated struct DeviceHello: Encodable, Sendable {
    var t = "hello"
    var `protocol` = DeviceProtocol.version
    var app: String
    var allows: Allows
    var paused: Bool
    /// Agents may also see and use windows here. Its own field: an older
    /// server would not let in a level it does not know.
    var screen: Bool
    var home: String
    var user: String
    var host: String
    var os: String
    var programs: [String]
    var hostKeys: [String]
}

nonisolated struct DeviceState: Encodable, Sendable {
    var t = "state"
    var allows: Allows
    var paused: Bool
    var screen: Bool
}

/// Why something was not done. The server turns the code into the words
/// an agent reads; `message` stands when it does not know the code.
nonisolated struct DeviceFailure: Error, Equatable {
    var code: String
    var message: String

    init(_ code: String, _ message: String = "") {
        self.code = code
        self.message = message
    }

    /// From errno.
    static func system(_ number: Int32 = errno, _ path: String = "") -> DeviceFailure {
        let names: [Int32: String] = [ENOENT: "ENOENT", EEXIST: "EEXIST", EACCES: "EACCES", EPERM: "EPERM", ENOTDIR: "ENOTDIR", EISDIR: "EISDIR"]
        var text = "\(String(cString: strerror(number)))\(path.isEmpty ? "" : ": \(path)")"
        // macOS's own lock on folders, which looks like any other refusal.
        if number == EPERM { text += ". macOS keeps somora out of there; the person can allow it in System Settings, Privacy & Security" }
        return DeviceFailure(names[number] ?? "E\(number)", text)
    }
}
