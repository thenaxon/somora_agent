using System.Globalization;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Somora.Core;

/// <summary>What the sessions are doing, kept current by the event stream. Not safe
/// for several threads. Swift compares copies to see a change: <see cref="Copy"/>
/// and <see cref="Equals(Activity?)"/> are there for that.</summary>
public sealed class Activity : IEquatable<Activity>
{
    public readonly record struct Marks(string? UnreadAt = null, string? SeenAt = null)
    {
        // ISO times compare as text
        public bool IsUnread => UnreadAt is { } unread && (SeenAt is not { } seen || string.CompareOrdinal(unread, seen) > 0);
    }

    private readonly HashSet<SessionRef> working = [];
    private readonly HashSet<SessionRef> asking = [];
    private readonly Dictionary<SessionRef, Marks> marks = [];
    /// <summary>Sessions heard of since the list was asked for: it may not have them yet.</summary>
    private readonly HashSet<SessionRef> heard = [];

    public IReadOnlySet<SessionRef> Working => working;
    public IReadOnlySet<SessionRef> Asking => asking;
    public IReadOnlyDictionary<SessionRef, Marks> AllMarks => marks;
    public IReadOnlySet<SessionRef> Unread => marks.Where(m => m.Value.IsUnread).Select(m => m.Key).ToHashSet();

    public void Apply(ActivityEvent e)
    {
        switch (e)
        {
            case ActivityEvent.Connected:
                // The server repeats who is working after every connect. A
                // question may have been answered while the link was down.
                working.Clear();
                asking.Clear();
                break;
            case ActivityEvent.Streaming(var about, var isStart):
                if (isStart) working.Add(about);
                else working.Remove(about);
                break;
            case ActivityEvent.Turn(var about, var at):
                heard.Add(about);
                var turned = marks.GetValueOrDefault(about);
                marks[about] = turned with { UnreadAt = Later(turned.UnreadAt, at) };
                break;
            case ActivityEvent.Seen(var about, var at):
                var seen = marks.GetValueOrDefault(about);
                marks[about] = seen with { SeenAt = Later(seen.SeenAt, at) };
                break;
            case ActivityEvent.QuestionOpen(var about, _, _): asking.Add(about); break;
            case ActivityEvent.QuestionClosed(var about, _): asking.Remove(about); break;
        }
    }

    /// <summary>Call before asking the server for the list that <see cref="Merge"/> takes.</summary>
    public void ListIsAskedFor() => heard.Clear();

    /// <summary>The full list. Events that came in meanwhile are newer and win; a
    /// session it does not have is gone.</summary>
    public void Merge(IReadOnlyDictionary<SessionRef, Marks> listed)
    {
        foreach (var (about, mark) in listed)
        {
            var known = marks.GetValueOrDefault(about);
            marks[about] = new Marks(Later(known.UnreadAt, mark.UnreadAt), Later(known.SeenAt, mark.SeenAt));
        }
        foreach (var gone in marks.Keys.Where(k => !listed.ContainsKey(k) && !heard.Contains(k)).ToList()) marks.Remove(gone);
    }

    private static string? Later(string? a, string? b) => a is null ? b : b is null ? a : string.CompareOrdinal(a, b) > 0 ? a : b;

    /// <summary>The session to open for an agent: one that asks, then one with
    /// something unread, then one at work, else its main conversation.
    /// Within each, the one with the newest reply — the id's order said
    /// nothing about that (2026-12-21 report).</summary>
    public string SessionToOpen(string agent)
    {
        string? Newest(IEnumerable<SessionRef> set) => set.Where(s => s.Agent == agent)
            .OrderByDescending(s => marks.GetValueOrDefault(s).UnreadAt ?? "", StringComparer.Ordinal)
            .ThenByDescending(s => s.Session, StringComparer.Ordinal)
            .Select(s => s.Session).FirstOrDefault();
        return Newest(asking) ?? Newest(Unread) ?? Newest(working) ?? "main";
    }

    /// <summary>Everything that holds for a session or, with <paramref name="session"/> null, for
    /// any session of the agent: "asks a question", "working", "unread".
    /// All of them, so a list does not hide unread behind working.</summary>
    public IReadOnlyList<string> States(string agent, string? session = null)
    {
        bool Has(IEnumerable<SessionRef> set) => set.Any(s => s.Agent == agent && (session is null || s.Session == session));
        var states = new List<string>();
        if (Has(asking)) states.Add("asks a question");
        if (Has(working)) states.Add("working");
        if (Has(Unread)) states.Add("unread");
        return states;
    }

    public Activity Copy()
    {
        var copy = new Activity();
        copy.working.UnionWith(working);
        copy.asking.UnionWith(asking);
        copy.heard.UnionWith(heard);
        foreach (var (about, mark) in marks) copy.marks[about] = mark;
        return copy;
    }

    public bool Equals(Activity? other) =>
        other is not null && working.SetEquals(other.working) && asking.SetEquals(other.asking) && heard.SetEquals(other.heard)
        && marks.Count == other.marks.Count && marks.All(m => other.marks.TryGetValue(m.Key, out var theirs) && theirs == m.Value);

    public override bool Equals(object? obj) => Equals(obj as Activity);
    public override int GetHashCode() => HashCode.Combine(working.Count, asking.Count, marks.Count);
}

/// <summary>A session as the menu lists it.</summary>
public sealed record RecentSession(string Id, string? Slug, bool IsMain, string? LastActivity)
{
    public string Title => IsMain ? "main" : string.IsNullOrEmpty(Slug) ? Id : Slug;

    /// <summary>The ones the desktop tile's menu shows for an agent: not main,
    /// newest activity first, three of them.</summary>
    public static IReadOnlyList<RecentSession> Pick(IEnumerable<RecentSession> sessions, int limit = 3) =>
        [.. sessions.Where(s => !s.IsMain).OrderByDescending(s => s.LastActivity ?? "", StringComparer.Ordinal).Take(limit)];
}

/// <summary>A row of `/chat/history`, as far as a notice needs it.</summary>
public sealed record HistoryEvent(
    [property: JsonPropertyName("kind")] string Kind,
    [property: JsonPropertyName("text")] string? Text = null,
    [property: JsonPropertyName("from_agent")] string? FromAgent = null);

public static partial class ReplyNotice
{
    /// <summary>The reply to tell the person about, or null: nothing said yet, or
    /// the reply went to another agent that had written.</summary>
    public static string? Text(IReadOnlyList<HistoryEvent> events)
    {
        var reply = events.Count - 1;
        while (reply >= 0 && events[reply].Kind is not ("assistant_message" or "user_message")) reply--;
        if (reply < 0 || events[reply].Kind != "assistant_message") return null;
        if (events.Take(reply).LastOrDefault(e => e.Kind == "user_message")?.FromAgent is not null) return null;
        var text = Plain(events[reply].Text ?? "");
        return text.Length == 0 ? null : text;
    }

    [GeneratedRegex(@"```[\s\S]*?(```|$)")]
    private static partial Regex Code { get; }
    [GeneratedRegex(@"!?\[([^\]]*)\]\([^)]*\)")]
    private static partial Regex Link { get; }
    [GeneratedRegex(@"^\s*(?:#{1,6}|[-*+>]|\d+\.)\s+", RegexOptions.Multiline)]
    private static partial Regex Head { get; }
    [GeneratedRegex(@"\*\*|__|`")]
    private static partial Regex Marked { get; }
    [GeneratedRegex(@"\s+")]
    private static partial Regex Space { get; }

    /// <summary>Markdown as one short line of text.</summary>
    public static string Plain(string markdown)
    {
        var text = Code.Replace(markdown, " … ");
        text = Link.Replace(text, "$1");
        text = Head.Replace(text, "");
        text = Marked.Replace(text, "");
        text = Space.Replace(text, " ").Trim();
        // Counted in what a person sees as one character.
        var signs = StringInfo.ParseCombiningCharacters(text);
        return signs.Length > 240 ? text[..signs[239]].Trim() + "…" : text;
    }
}

/// <summary>An entry of somora's inbox.</summary>
public sealed record InboxEntry(string Key, string Title, string Text, double FirstSeen, string? Url = null, double? ReadAt = null, double? ResolvedAt = null, string? Muted = null)
{
    [JsonIgnore]
    public bool WantsAttention => ReadAt is null && ResolvedAt is null && Muted is null;

    /// <summary>`somora:card/&lt;project&gt;/&lt;id&gt;` opens on its board.</summary>
    [JsonIgnore]
    public (string Project, string Id)? Card
    {
        get
        {
            const string start = "somora:card/";
            if (Url is null || !Url.StartsWith(start, StringComparison.Ordinal)) return null;
            var parts = Url[start.Length..].Split('/', StringSplitOptions.RemoveEmptyEntries).Select(Uri.UnescapeDataString).ToArray();
            return parts.Length == 2 ? (parts[0], parts[1]) : null;
        }
    }
}

/// <summary>Remembers which inbox entries were announced.</summary>
public sealed class InboxAnnouncer
{
    private Dictionary<string, double>? known;

    /// <summary>The entries to announce now. The first list is what was there
    /// before the app looked, so it announces nothing.</summary>
    public IReadOnlyList<InboxEntry> News(IReadOnlyList<InboxEntry> entries)
    {
        var before = known;
        known = [];
        foreach (var entry in entries) known[entry.Key] = entry.FirstSeen;
        if (before is null) return [];
        return [.. entries.Where(e => e.WantsAttention && !(before.TryGetValue(e.Key, out var seen) && seen == e.FirstSeen))];
    }
}

/// <summary>somora's version numbers: parts compared as numbers, so 2026.1221.4 is
/// newer than 2026.930.9 and 2026.09.29.12.</summary>
public static class ServerVersion
{
    public static IReadOnlyList<long> Parts(string version) =>
        [.. version.Split('.', StringSplitOptions.RemoveEmptyEntries).Select(p => long.TryParse(string.Concat(p.TakeWhile(char.IsAsciiDigit)), NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n : 0)];

    /// <summary>Whether <paramref name="have"/> is at least <paramref name="minimum"/>. A server that does not say
    /// its version (older than May 2026) is not.</summary>
    public static bool Satisfies(string? have, string minimum)
    {
        if (have is null) return false;
        var a = Parts(have);
        var b = Parts(minimum);
        for (var i = 0; i < Math.Max(a.Count, b.Count); i++)
        {
            var x = i < a.Count ? a[i] : 0;
            var y = i < b.Count ? b[i] : 0;
            if (x != y) return x > y;
        }
        return true;
    }
}
