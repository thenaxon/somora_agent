import Foundation

/// An agent that watches a terminal asks the same thing every few seconds.
/// The first time stands in the log, the ones after it as one line that
/// says how many there were. Nothing is left out.
nonisolated struct DeedRepeats {
    private struct Key: Hashable {
        var agent: String
        var session: String?
        var kind: String
        var what: String
    }
    private struct Known {
        var latest: DeviceDeed
        /// The first and the number of those not written down yet.
        var since: Date?
        var count = 0
    }

    /// Asked again within this time, it is the same watching.
    static let gap: TimeInterval = 600
    /// Watching that goes on gets a line this often.
    static let most: TimeInterval = 3600
    private var known: [Key: Known] = [:]

    private static func key(_ deed: DeviceDeed) -> Key { Key(agent: deed.agent, session: deed.session, kind: deed.kind, what: deed.what) }

    /// What happens on the screen stands line by line, however alike.
    static func isScreen(_ deed: DeviceDeed) -> Bool { DeviceDeed.screenKinds.contains(deed.kind) }

    /// This was asked a moment ago, too, and answered quickly.
    func isRepeat(_ deed: DeviceDeed, now: Date = .now) -> Bool {
        !Self.isScreen(deed) && (known[Self.key(deed)].map { now.timeIntervalSince($0.latest.started) < Self.gap } ?? false)
    }

    /// What is to be written down now that this one has ended.
    mutating func add(_ deed: DeviceDeed) -> [DeviceDeed] {
        if Self.isScreen(deed) { return settle(before: (deed.ended ?? deed.started).addingTimeInterval(-Self.gap)) + [deed] }
        let now = deed.ended ?? deed.started, key = Self.key(deed)
        var lines = settle(before: now.addingTimeInterval(-Self.gap))
        let wasQuick = now.timeIntervalSince(deed.started) < 1
        guard wasQuick, var entry = known[key], entry.latest.outcome == deed.outcome else {
            // Another end or a longer one is news.
            if let old = known.removeValue(forKey: key) { lines += Self.line(old) }
            if wasQuick { known[key] = Known(latest: deed) }
            return lines + [deed]
        }
        entry.count += 1
        entry.since = entry.since ?? deed.started
        entry.latest = deed
        if let since = entry.since, now.timeIntervalSince(since) >= Self.most {
            lines += Self.line(entry)
            entry.since = nil
            entry.count = 0
        }
        known[key] = entry
        return lines
    }

    /// Those that ended before then; all without a date.
    mutating func settle(before date: Date = .distantFuture) -> [DeviceDeed] {
        let over = known.filter { $0.value.latest.started < date }
        for key in over.keys { known[key] = nil }
        return over.values.flatMap(Self.line).sorted { $0.started < $1.started }
    }

    private static func line(_ entry: Known) -> [DeviceDeed] {
        guard entry.count > 0, let since = entry.since else { return [] }
        var deed = entry.latest
        let until = DeviceLog.stamp(entry.latest.started, "HH:mm")
        deed.started = since
        deed.ended = since
        deed.outcome = "\(deed.outcome ?? ""), \(entry.count) more time\(entry.count == 1 ? "" : "s") until \(until)"
        return [deed]
    }
}
