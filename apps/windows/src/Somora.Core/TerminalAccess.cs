namespace Somora.Core;

/// <summary>How the terminal helper learns what to open and with which key. The
/// app hands it out once per ticket over a channel only this user can
/// reach; the key is never in a file or a command line.</summary>
public sealed record TerminalAccess(Uri Server, string? Key = null, string? Tmux = null, string? Target = null, bool? IsHere = null)
{
    /// <summary>It is on this machine: no way over the server is needed.</summary>
    public bool? IsHere { get; init; } = IsHere;

    /// <summary>The WebSocket of the terminal.</summary>
    [System.Text.Json.Serialization.JsonIgnore]
    public Uri AttachUrl
    {
        get
        {
            var server = UrlParts.Of(Server) ?? throw new InvalidOperationException("Not the address of a server.");
            var parts = (server with { Scheme = server.Scheme.Equals("https", StringComparison.OrdinalIgnoreCase) ? "wss" : "ws" })
                .Appending(Tmux is null ? "terminal/attach" : "tmux/attach");
            if (Tmux is { } tmux)
            {
                // The session gets larger with the window (docs/api.md in somora).
                parts = Target is { } on ? parts.Asking(("session", tmux), ("target", on), ("grow", "1")) : parts.Asking(("session", tmux), ("grow", "1"));
            }
            else if (Target is { } target) parts = parts.Asking(("target", target));
            return parts.ToUri()!;
        }
    }

    [System.Text.Json.Serialization.JsonIgnore]
    public string Title => Target is { } target ? $"{Tmux ?? "shell"} on {target} · somora" : $"{Tmux ?? "shell"} · somora";
}

/// <summary>Tickets for the terminal helper. Not safe for several threads.</summary>
public sealed class TicketBook
{
    private readonly Dictionary<string, (TerminalAccess Access, DateTimeOffset Until)> open = [];

    public string Issue(TerminalAccess access, DateTimeOffset? now = null)
    {
        var at = now ?? DateTimeOffset.UtcNow;
        foreach (var old in open.Where(o => o.Value.Until <= at).Select(o => o.Key).ToList()) open.Remove(old);
        var ticket = Guid.NewGuid().ToString().ToUpperInvariant();
        open[ticket] = (access, at.AddSeconds(60));
        return ticket;
    }

    /// <summary>Works once.</summary>
    public TerminalAccess? Redeem(string ticket, DateTimeOffset? now = null) =>
        open.Remove(ticket, out var entry) && entry.Until > (now ?? DateTimeOffset.UtcNow) ? entry.Access : null;
}

/// <summary>What the server closes a terminal with (docs/api.md in somora).</summary>
public static class TerminalEnd
{
    /// <summary>The reason to stop, or null to connect again.</summary>
    public static string? Final(int closeCode, string reason) => closeCode switch
    {
        1000 => "",
        1008 => reason.Length == 0 ? "This session does not exist." : reason,
        1011 => reason.Length == 0 ? "The terminal could not start." : reason,
        _ => null,
    };

    public static TimeSpan RetryDelay(int attempt) => TimeSpan.FromSeconds(Math.Min(15, Math.Pow(2, Math.Min(attempt, 5) - 1)));
}
