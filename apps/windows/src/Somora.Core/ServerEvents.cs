using System.Text;
using System.Text.Json;

namespace Somora.Core;

/// <summary>Cuts a server-sent event stream into events.</summary>
public sealed class EventStreamParser
{
    public sealed record Event(string Name, string Data);

    private readonly List<byte> line = [];
    private string name = "";
    private readonly List<string> data = [];

    /// <summary>One byte in, an event out when it completed one.</summary>
    public Event? Feed(byte value)
    {
        if (value != (byte)'\n')
        {
            line.Add(value);
            return null;
        }
        if (line.Count > 0 && line[^1] == (byte)'\r') line.RemoveAt(line.Count - 1);
        var text = Encoding.UTF8.GetString([.. line]);
        line.Clear();
        if (text.Length == 0)
        {
            var done = data.Count == 0 ? null : new Event(name.Length == 0 ? "message" : name, string.Join('\n', data));
            name = "";
            data.Clear();
            return done;
        }
        var at = text.IndexOf(':');
        var field = at < 0 ? text : text[..at];
        var content = at < 0 ? "" : text[(at + 1)..];
        if (content.StartsWith(' ')) content = content[1..];
        switch (field)
        {
            case "event": name = content; break;
            case "data": data.Add(content); break;
        }
        return null;
    }
}

/// <summary>`/activity/stream`, as far as the app uses it.</summary>
public abstract record ActivityEvent
{
    private ActivityEvent() { }

    public sealed record Connected : ActivityEvent;
    public sealed record Heartbeat : ActivityEvent;
    public sealed record Streaming(SessionRef Session, bool IsStart) : ActivityEvent;
    public sealed record Turn(SessionRef Session, string UnreadAt) : ActivityEvent;
    public sealed record Seen(SessionRef Session, string SeenAt) : ActivityEvent;
    public sealed record QuestionOpen(SessionRef Session, string Id, string Text) : ActivityEvent;
    public sealed record QuestionClosed(SessionRef Session, string? Id) : ActivityEvent;
    public sealed record Card : ActivityEvent;

    private sealed record Payload
    {
        public string? Agent { get; init; }
        public string? Session { get; init; }
        public string? Phase { get; init; }
        public string? UnreadAt { get; init; }
        public string? SeenAt { get; init; }
        public string? QuestionId { get; init; }
        public string? Question { get; init; }
    }

    /// <summary>The event, or null when the app does not know or cannot read it.</summary>
    public static ActivityEvent? Parse(EventStreamParser.Event e)
    {
        switch (e.Name)
        {
            case "status": return new Connected();
            case "heartbeat": return new Heartbeat();
            case "card": return new Card();
        }
        Payload? p;
        try { p = JsonSerializer.Deserialize<Payload>(e.Data, Json.Options); } catch (JsonException) { return null; }
        if (p is not { Agent: { } agent, Session: { } session }) return null;
        var about = new SessionRef(agent, session);
        return (e.Name, p.Phase) switch
        {
            ("streaming", "start") => new Streaming(about, true),
            ("streaming", "end") => new Streaming(about, false),
            ("turn", _) => p.UnreadAt is { } at ? new Turn(about, at) : null,
            ("seen", _) => p.SeenAt is { } at ? new Seen(about, at) : null,
            ("question", "open") => p is { QuestionId: { } id, Question: { } text } ? new QuestionOpen(about, id, text) : null,
            ("question", "closed") => new QuestionClosed(about, p.QuestionId),
            _ => null,
        };
    }
}

public readonly record struct SessionRef(string Agent, string Session);
