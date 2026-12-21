import Foundation

/// What the app was started with. In normal use there is nothing: the
/// server and the open windows are remembered. These are for checks.
struct LaunchOptions {
    /// A server to use for this run only.
    var server: URL?
    var keyFile: String?
    /// Runs SelfCheck and writes its report here (debug builds).
    var checkReport: String?
    /// Offers this Mac to the server's agents under this name, with files
    /// and commands (debug builds).
    var device: String?

    init(arguments: [String]) {
        var rest = arguments.dropFirst().makeIterator()
        while let name = rest.next() {
            switch name {
            case "--server": server = rest.next().flatMap { ServerAddress($0)?.url }
            case "--key-file": keyFile = rest.next()
            case "--device": device = rest.next()
            case "--self-check": checkReport = rest.next()
            default: break
            }
        }
    }

    var key: String? {
        keyFile.flatMap { try? String(contentsOfFile: $0, encoding: .utf8) }?.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
