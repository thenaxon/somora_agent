using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Somora.Core;

/// <summary>What a window of its own shows. The web client has the same
/// (web/src/lib/mac-app.ts in somora).</summary>
[JsonPolymorphic(TypeDiscriminatorPropertyName = "view")]
[JsonDerivedType(typeof(Chat), "chat")]
[JsonDerivedType(typeof(File), "file")]
[JsonDerivedType(typeof(Panel), "panel")]
public abstract partial record SingleView
{
    private SingleView() { }

    public sealed record Chat([property: JsonPropertyName("agent")] string Agent, [property: JsonPropertyName("session")] string Session) : SingleView;
    public sealed record File([property: JsonPropertyName("path")] string Path) : SingleView;
    /// <summary>One of the desktop's windows, by its name ("sessions", "media", "projects").
    /// The page decides which it has; a new one needs no new app.</summary>
    public sealed record Panel([property: JsonPropertyName("panel")] string Name) : SingleView;

    [GeneratedRegex(@"\A[a-z][a-z-]{0,39}\z")]
    private static partial Regex PanelName { get; }

    /// <summary>From a page's message.</summary>
    public static SingleView? FromMessage(JsonElement message) =>
        message.ValueKind == JsonValueKind.Object ? From(name => Json.Text(message, name)) : null;

    private static SingleView? From(Func<string, string?> field) => field("view") switch
    {
        "chat" => field("agent") is { Length: > 0 } agent && field("session") is { Length: > 0 } session ? new Chat(agent, session) : null,
        "file" => field("path") is { Length: > 0 } path ? new File(path) : null,
        "panel" => field("panel") is { } name && PanelName.IsMatch(name) ? new Panel(name) : null,
        _ => null,
    };

    /// <summary>From an address of the web client, or null for the desktop.</summary>
    public static SingleView? FromUrl(Uri url)
    {
        var fields = new Dictionary<string, string?>();
        // Of two with one name the last counts, also when it has no value.
        foreach (var (name, value) in UrlParts.Items(UrlParts.Of(url)?.Query)) fields[name] = value;
        if (fields.GetValueOrDefault("view") == "chat" && fields.GetValueOrDefault("session") is null) fields["session"] = "main";
        return From(name => fields.GetValueOrDefault(name));
    }

    public Uri Url(Uri server)
    {
        var page = (UrlParts.Of(server) ?? throw new ArgumentException("Not the address of a server.", nameof(server))).Appending("web/");
        return (this switch
        {
            Chat chat => page.Asking(("view", "chat"), ("agent", chat.Agent), ("session", chat.Session)),
            File file => page.Asking(("view", "file"), ("path", file.Path)),
            Panel panel => page.Asking(("view", "panel"), ("panel", panel.Name)),
            _ => page,
        }).ToUri()!;
    }

    /// <summary>The same content, with a session under either of its spellings.</summary>
    public bool IsSame(SingleView other) => (this, other) switch
    {
        (Chat a, Chat b) => a.Agent == b.Agent && Core.Session.IsSame(a.Session, b.Session),
        (File a, File b) => a.Path == b.Path,
        (Panel a, Panel b) => a.Name == b.Name,
        _ => false,
    };
}

public static partial class Session
{
    [GeneratedRegex(@"\A(?:\d{8}-\d{6}_)+")]
    private static partial Regex Time { get; }

    /// <summary>A session has a full id (`20260923-130655_plan`) and a name (`plan`).
    /// Only the time may differ: names hold underscores too.</summary>
    public static bool IsSame(string a, string b) => a == b || Name(a) == b || Name(b) == a;

    /// <summary>The name, without the time it was made.</summary>
    public static string Name(string id) => Time.Replace(id, "");
}
