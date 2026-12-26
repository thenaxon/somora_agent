using System.Text;
using System.Text.Json;

namespace Somora.Core;

/// <summary>What a page of the web client may ask of the app. Every message has
/// fixed fields; none carries a command to run.</summary>
public abstract record PageMessage
{
    private PageMessage() { }

    public sealed record DesktopReady : PageMessage;
    /// <param name="Draft">What was typed but not sent, as the page packed it.</param>
    public sealed record OpenWindow(SingleView View, string Title, double? Width, double? Height, string? Draft) : PageMessage;
    public sealed record OpenChat(string Agent, string Session) : PageMessage;
    public sealed record SessionChanged(string Agent, string Session) : PageMessage;
    public sealed record OpenBrowser(string Id, string Title) : PageMessage;
    /// <summary>A tmux session, on a resource when <paramref name="Target"/> is there, or a shell.</summary>
    public sealed record OpenTerminal(string? Tmux, string? Target) : PageMessage;
    /// <summary>A display preference was stored, or removed (null).</summary>
    public sealed record Preference(string Key, string? Value) : PageMessage;

    /// <summary>The message, or null when it is none the app knows or allows.</summary>
    public static PageMessage? Parse(JsonElement body)
    {
        if (body.ValueKind != JsonValueKind.Object || Json.Text(body, "type") is not { } type) return null;

        string? Text(string name, int max = 4096) =>
            Json.Text(body, name) is { Length: > 0 } value && Encoding.UTF8.GetByteCount(value) <= max ? value : null;
        double? Number(string name) => body.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number) ? number : null;
        bool Has(string name) => body.TryGetProperty(name, out _);

        switch (type)
        {
            case "desktopReady":
                return new DesktopReady();
            case "openWindow":
                if (!body.TryGetProperty("view", out var raw) || SingleView.FromMessage(raw) is not { } view) return null;
                return new OpenWindow(view, Text("title", 400) ?? "somora", Number("width"), Number("height"), Text("draft", 1_000_000));
            case "openChat" or "sessionChanged":
                if (Text("agent", 200) is not { } agent || Text("session", 400) is not { } session) return null;
                return type == "openChat" ? new OpenChat(agent, session) : new SessionChanged(agent, session);
            case "openBrowser":
                return Text("id", 400) is { } id ? new OpenBrowser(id, Text("title", 400) ?? id) : null;
            case "openTerminal":
                // Named but unusable must not turn into a plain shell.
                if (Has("tmux") && Text("tmux", 400) is null) return null;
                if (Has("target") && Text("target", 400) is null) return null;
                return new OpenTerminal(Text("tmux", 400), Text("target", 400));
            case "preference":
                if (Text("key", 400) is not { } key || !DisplayPreferences.IsShared(key)) return null;
                // An empty or too long text is refused and does not remove it.
                var isText = body.TryGetProperty("value", out var given) && given.ValueKind == JsonValueKind.String;
                if (isText && Text("value", 200_000) is null) return null;
                return new Preference(key, isText ? Text("value", 200_000) : null);
            default:
                return null;
        }
    }
}

/// <summary>Which of the web client's stored settings every window should share:
/// theme, text sizes, what a chat shows. Layouts belong to the desktop.</summary>
public static class DisplayPreferences
{
    public static bool IsShared(string key) => key == "somora-chat-zoom" || key.StartsWith("somora.", StringComparison.Ordinal);
}
