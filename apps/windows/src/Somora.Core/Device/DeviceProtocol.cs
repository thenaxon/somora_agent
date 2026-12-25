using System.Buffers.Binary;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Somora.Core;

/// <summary>What agents may do on this machine.</summary>
[JsonConverter(typeof(AllowsConverter))]
public enum Allows
{
    Nothing,
    Files,
    FilesAndCommands,
}

/// <summary>Exactly the three texts of the protocol, nothing else.</summary>
internal sealed class AllowsConverter : JsonConverter<Allows>
{
    public override Allows Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options) =>
        (reader.TokenType == JsonTokenType.String ? reader.GetString() : null) switch
        {
            "nothing" => Allows.Nothing,
            "files" => Allows.Files,
            "files and commands" => Allows.FilesAndCommands,
            _ => throw new JsonException("Not a level."),
        };

    public override void Write(Utf8JsonWriter writer, Allows value, JsonSerializerOptions options) => writer.WriteStringValue(value switch
    {
        Allows.Files => "files",
        Allows.FilesAndCommands => "files and commands",
        _ => "nothing",
    });
}

/// <summary>What goes over the line to the server. The other side is
/// `src/clients/protocol.ts` in the somora repository.
///
/// Text messages are JSON, `t` names the kind. Binary ones carry data:
/// four bytes operation number (big endian), one byte channel, the data.</summary>
public static class DeviceProtocol
{
    public const int Version = 1;
    /// <summary>Larger data goes in pieces, so that a download does not hold up a terminal.</summary>
    public const int Piece = 64 * 1024;

    public static class Channel
    {
        public const byte Input = 0;
        public const byte Output = 1;
        public const byte Errors = 2;
    }

    public static byte[] Frame(uint id, byte channel, ReadOnlySpan<byte> data)
    {
        var frame = new byte[data.Length + 5];
        BinaryPrimitives.WriteUInt32BigEndian(frame, id);
        frame[4] = channel;
        data.CopyTo(frame.AsSpan(5));
        return frame;
    }

    /// <summary>Null when it is too short to be one. The data is not copied.</summary>
    public static (uint Id, byte Channel, ReadOnlyMemory<byte> Data)? Parse(ReadOnlyMemory<byte> frame) =>
        frame.Length < 5 ? null : (BinaryPrimitives.ReadUInt32BigEndian(frame.Span), frame.Span[4], frame[5..]);
}

// Whole numbers are 64 bits wide here, as Swift's Int is.
public sealed record TerminalSize(long Cols, long Rows);

/// <summary>One operation, as an agent asked for it.</summary>
public sealed record DeviceRequest
{
    public required uint Id { get; init; }
    public required string Op { get; init; }
    public required string Agent { get; init; }
    public string? Session { get; init; }
    public string? Path { get; init; }
    /// <summary>For `write`: create, replace or append.</summary>
    public string? Mode { get; init; }
    public long? Permissions { get; init; }
    public string? Command { get; init; }
    public string? Cwd { get; init; }
    public long? TimeoutMs { get; init; }
    public long? MaxOutput { get; init; }
    public TerminalSize? Terminal { get; init; }
    public string? Pattern { get; init; }
    public long? Limit { get; init; }
    public string? Include { get; init; }
    public bool? CaseInsensitive { get; init; }
    public long? Context { get; init; }
    public bool? FilesOnly { get; init; }
    /// <summary>The name of a background command.</summary>
    public string? Job { get; init; }
    /// <summary>For `job-kill`: TERM, KILL, INT or HUP.</summary>
    public string? Signal { get; init; }
    /// <summary>For `screen`: windows or look.</summary>
    public string? Action { get; init; }
    /// <summary>For `screen`: the window's number, as `windows` gave it.</summary>
    public long? Window { get; init; }
    /// <summary>For `screen` look: whether a picture is wanted, and its longest side
    /// in points (0: as it is).</summary>
    public bool? Picture { get; init; }
    public long? MaxEdge { get; init; }
    /// <summary>For `screen` look: only elements with this text.</summary>
    public string? Find { get; init; }
    /// <summary>For `screen` windows: only those of programs with this in the name;
    /// for open: the program, by name or bundle id.</summary>
    public string? App { get; init; }
    /// <summary>For `screen` open: a file to open, or a web address.</summary>
    public string? File { get; init; }
    public string? Url { get; init; }
    /// <summary>For `screen` open, act and release: the turn the server says runs
    /// in the session now. Control of the screen belongs to it.</summary>
    public string? Turn { get; init; }
    /// <summary>For `screen` act: the hand and what it needs.</summary>
    public string? Verb { get; init; }
    public string? Element { get; init; }
    public double? X { get; init; }
    public double? Y { get; init; }
    public string? To { get; init; }
    public double? ToX { get; init; }
    public double? ToY { get; init; }
    public string? Text { get; init; }
    public string? Value { get; init; }
    public string? Keys { get; init; }
    public string? Direction { get; init; }
    public long? Amount { get; init; }
    public IReadOnlyList<string>? Menu { get; init; }
    public bool? Front { get; init; }
    /// <summary>A release: the server says the turn is over.</summary>
    public bool? Ended { get; init; }
}

public abstract record ServerMessage
{
    private ServerMessage() { }

    public sealed record Welcome(string Name) : ServerMessage;
    /// <summary>The machine is called this now.</summary>
    public sealed record Renamed(string Name) : ServerMessage;
    public sealed record Open(DeviceRequest Request) : ServerMessage;
    /// <summary>All input has come.</summary>
    public sealed record End(uint Id) : ServerMessage;
    public sealed record Resize(uint Id, TerminalSize Size) : ServerMessage;
    public sealed record Cancel(uint Id) : ServerMessage;
    /// <summary>From a newer server.</summary>
    public sealed record Unknown : ServerMessage;

    private sealed record Named(string Name);
    private sealed record Numbered(uint Id);

    /// <summary>Throws a <see cref="JsonException"/> when it is no message or something
    /// is missing in it; the line passes over those.</summary>
    public static ServerMessage Parse(string text)
    {
        using var document = JsonDocument.Parse(text);
        var body = document.RootElement;
        if (body.ValueKind != JsonValueKind.Object || Json.Text(body, "t") is not { } kind) throw new JsonException("A message without a kind.");
        T Read<T>() => body.Deserialize<T>(Json.Options) ?? throw new JsonException("An empty message.");
        return kind switch
        {
            "welcome" => new Welcome(Read<Named>().Name),
            "name" => new Renamed(Read<Named>().Name),
            "open" => new Open(Read<DeviceRequest>()),
            "end" => new End(Read<Numbered>().Id),
            "resize" => new Resize(Read<Numbered>().Id, Read<TerminalSize>()),
            "cancel" => new Cancel(Read<Numbered>().Id),
            _ => new Unknown(),
        };
    }
}

/// <summary>The first message: who this is.</summary>
public sealed record DeviceHello
{
    public string T => "hello";
    public int Protocol => DeviceProtocol.Version;
    public required string App { get; init; }
    public required Allows Allows { get; init; }
    public required bool Paused { get; init; }
    /// <summary>Agents may also see and use windows here. Its own field: an older
    /// server would not let in a level it does not know.</summary>
    public required bool Screen { get; init; }
    /// <summary>The server only lets in one that begins with "/" (src/clients/hub.ts).</summary>
    public required string Home { get; init; }
    public required string User { get; init; }
    public required string Host { get; init; }
    public required string Os { get; init; }
    public required IReadOnlyList<string> Programs { get; init; }
    public required IReadOnlyList<string> HostKeys { get; init; }

    public string ToJson() => JsonSerializer.Serialize(this, Json.Options);
}

public sealed record DeviceState(Allows Allows, bool Paused, bool Screen)
{
    public string T => "state";

    public string ToJson() => JsonSerializer.Serialize(this, Json.Options);
}

/// <summary>Why something was not done. The server turns the code into the words
/// an agent reads; the message stands when it does not know the code.</summary>
public sealed class DeviceFailure(string code, string message = "") : Exception(message)
{
    public string Code { get; } = code;
}
