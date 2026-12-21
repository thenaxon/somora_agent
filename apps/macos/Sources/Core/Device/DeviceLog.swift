import Foundation

/// What agents did here, one line each, a file per month. Neither the
/// content of files nor the output of commands. Nothing is deleted.
nonisolated struct DeviceLog: Sendable {
    let folder: URL

    struct Line: Identifiable, Equatable, Sendable {
        let id: Int
        var time: String
        var who: String
        var kind: String
        var what: String
        var outcome: String
    }

    static func stamp(_ date: Date, _ format: String) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = format
        return formatter.string(from: date)
    }

    func file(for date: Date = .now) -> URL { folder.appending(path: "\(Self.stamp(date, "yyyy-MM")).log") }

    func add(_ deed: DeviceDeed) throws {
        // One line and one column each, whatever is in a command.
        func clean(_ text: String) -> String { text.replacing("\\", with: "\\\\").replacing("\n", with: "\\n").replacing("\r", with: "\\r").replacing("\t", with: "\\t") }
        let seconds = (deed.ended ?? .now).timeIntervalSince(deed.started)
        let took = seconds < 1 ? "" : seconds < 120 ? ", \(Int(seconds)) s" : ", \(Int(seconds / 60)) min"
        let line = [Self.stamp(deed.started, "yyyy-MM-dd HH:mm:ss"), [deed.agent, deed.session].compactMap(\.self).joined(separator: "/"), deed.kind, deed.command, (deed.outcome ?? "") + took].map(clean).joined(separator: "\t") + "\n"
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let fd = open(file(for: deed.started).path(percentEncoded: false), O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw DeviceFailure.system() }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try handle.write(contentsOf: Data(line.utf8))
    }

    /// The latest lines of this month and the one before, newest first.
    func latest(_ count: Int = 1000) -> [Line] {
        let before = Calendar.current.date(byAdding: .month, value: -1, to: .now) ?? .now
        let lines = [before, .now].flatMap { ((try? String(contentsOf: file(for: $0), encoding: .utf8)) ?? "").split(separator: "\n") }
        return lines.enumerated().suffix(count).reversed().compactMap { index, line in
            let parts = line.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
            return parts.count == 5 ? Line(id: index, time: parts[0], who: parts[1], kind: parts[2], what: parts[3], outcome: parts[4]) : nil
        }
    }
}
