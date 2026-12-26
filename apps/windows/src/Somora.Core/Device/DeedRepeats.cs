namespace Somora.Core;

/// <summary>An agent that watches a terminal asks the same thing every few seconds.
/// The first time stands in the log, the ones after it as one line that
/// says how many there were. Nothing is left out. Not safe for several
/// threads.</summary>
public sealed class DeedRepeats
{
    private readonly record struct Key(string Agent, string? Session, string Kind, string What);

    /// <param name="Since">The first and the number of those not written down yet.</param>
    private sealed record Known(DeviceDeed Latest, DateTimeOffset? Since = null, int Count = 0);

    /// <summary>Asked again within this time, it is the same watching.</summary>
    public static readonly TimeSpan Gap = TimeSpan.FromSeconds(600);
    /// <summary>Watching that goes on gets a line this often.</summary>
    public static readonly TimeSpan Most = TimeSpan.FromSeconds(3600);
    private readonly Dictionary<Key, Known> known = [];

    private static Key KeyOf(DeviceDeed deed) => new(deed.Agent, deed.Session, deed.Kind, deed.What);

    /// <summary>What happens on the screen stands line by line, however alike.</summary>
    public static bool IsScreen(DeviceDeed deed) => DeviceDeed.ScreenKinds.Contains(deed.Kind);

    /// <summary>This was asked a moment ago, too, and answered quickly.</summary>
    public bool IsRepeat(DeviceDeed deed, DateTimeOffset? now = null) =>
        !IsScreen(deed) && known.TryGetValue(KeyOf(deed), out var before) && (now ?? DateTimeOffset.Now) - before.Latest.Started < Gap;

    /// <summary>What is to be written down now that this one has ended.</summary>
    public IReadOnlyList<DeviceDeed> Add(DeviceDeed deed)
    {
        var now = deed.Ended ?? deed.Started;
        var lines = Settle(now - Gap);
        if (IsScreen(deed)) return [.. lines, deed];
        var key = KeyOf(deed);
        var wasQuick = now - deed.Started < TimeSpan.FromSeconds(1);
        if (!wasQuick || !known.TryGetValue(key, out var entry) || entry.Latest.Outcome != deed.Outcome)
        {
            // Another end or a longer one is news.
            if (known.Remove(key, out var old)) lines = [.. lines, .. LineOf(old)];
            if (wasQuick) known[key] = new Known(deed);
            return [.. lines, deed];
        }
        entry = new Known(deed, entry.Since ?? deed.Started, entry.Count + 1);
        if (now - entry.Since >= Most)
        {
            lines = [.. lines, .. LineOf(entry)];
            entry = new Known(deed);
        }
        known[key] = entry;
        return lines;
    }

    /// <summary>Those that ended before then; all without a date.</summary>
    public IReadOnlyList<DeviceDeed> Settle(DateTimeOffset? before = null)
    {
        var over = known.Where(k => k.Value.Latest.Started < (before ?? DateTimeOffset.MaxValue)).ToList();
        foreach (var (key, _) in over) known.Remove(key);
        return [.. over.SelectMany(o => LineOf(o.Value)).OrderBy(d => d.Started)];
    }

    private static IEnumerable<DeviceDeed> LineOf(Known entry)
    {
        if (entry is not { Count: > 0, Since: { } since }) return [];
        var until = DeviceLog.Stamp(entry.Latest.Started, "HH:mm");
        return [entry.Latest with { Started = since, Ended = since, Outcome = $"{entry.Latest.Outcome}, {entry.Count} more time{(entry.Count == 1 ? "" : "s")} until {until}" }];
    }
}
