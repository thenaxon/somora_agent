using System.Globalization;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;
using Somora.Core;

namespace Somora.App;

/// <summary>The cookie the web pages need, as the server sent it.</summary>
internal sealed record LoginCookie(string Name, string Value, string Path, bool IsSecure, bool IsHttpOnly, TimeSpan? Lifetime)
{
    /// <summary>The value stays as it is written. .NET's own container would drop
    /// what it does not know.</summary>
    public static LoginCookie? Parse(string header)
    {
        var parts = header.Split(';', StringSplitOptions.TrimEntries);
        var at = parts[0].IndexOf('=');
        if (at < 1) return null;
        var fields = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var part in parts.Skip(1))
        {
            var sign = part.IndexOf('=');
            fields[sign < 0 ? part : part[..sign]] = sign < 0 ? "" : part[(sign + 1)..];
        }
        return new(
            parts[0][..at], parts[0][(at + 1)..],
            fields.GetValueOrDefault("path") is { Length: > 0 } path ? path : "/",
            fields.ContainsKey("secure"), fields.ContainsKey("httponly"),
            int.TryParse(fields.GetValueOrDefault("max-age"), NumberStyles.None, CultureInfo.InvariantCulture, out var seconds) ? TimeSpan.FromSeconds(seconds) : null);
    }

    /// <summary>It is a secret.</summary>
    public override string ToString() => $"LoginCookie {Name}";
}

internal sealed record AgentInfo(string Name, string? Icon = null);

/// <summary>Talks to one somora server with its login key.</summary>
internal sealed class ServerClient : IDisposable
{
    /// <summary>The server answered, but not as it should.</summary>
    public class Failure(string text) : Exception(text);
    public sealed class WrongKey() : Failure("The server does not accept this key. On the server, somora key shows it.");
    public sealed class TooManyTries() : Failure("Too many wrong keys from this PC. The server asks to wait a minute.");
    public sealed class NotSomora() : Failure("There is no somora at this address.");
    public sealed class Status(int code, string text) : Failure(text.Length == 0 ? $"The server answered with status {code}." : text);

    private static readonly TimeSpan patience = TimeSpan.FromSeconds(20);
    /// <summary>The server sends a heartbeat, so a silent connection is a dead one.</summary>
    private static readonly TimeSpan silence = TimeSpan.FromSeconds(90);

    public Uri Url { get; }
    public string? Key { get; }
    private readonly HttpClient http;

    /// <param name="handler">Something else than the network, for tests.</param>
    public ServerClient(Uri url, string? key, HttpMessageHandler? handler = null)
    {
        Url = url;
        Key = key;
        http = new HttpClient(handler ?? new SocketsHttpHandler { UseCookies = false }) { Timeout = Timeout.InfiniteTimeSpan };
    }

    public void Dispose() => http.Dispose();

    /// <summary>GET, or POST with a body.</summary>
    private HttpRequestMessage Request(string path, Dictionary<string, string>? body = null, params (string Name, string Value)[] query)
    {
        var address = UrlParts.Of(Url)!.Appending(path);
        if (query.Length > 0) address = address.Asking(query);
        var request = new HttpRequestMessage(body is null ? HttpMethod.Get : HttpMethod.Post, address.ToUri());
        if (Key is not null)
        {
            // Not checked: a key with signs that no header may have is a wrong
            // key, which the server says, and not a failure of its own.
            request.Headers.TryAddWithoutValidation("Authorization", $"Bearer {Key}");
        }
        if (body is not null)
        {
            request.Content = new ByteArrayContent(Json.Bytes(body));
            request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        }
        return request;
    }

    /// <summary>Runs it for so long at most; too late is a <see cref="TimeoutException"/>.</summary>
    private static async Task<T> Within<T>(TimeSpan time, CancellationToken cancel, Func<CancellationToken, Task<T>> work)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        limit.CancelAfter(time);
        try { return await work(limit.Token); }
        catch (OperationCanceledException) when (!cancel.IsCancellationRequested) { throw new TimeoutException(); }
    }

    private Task<(HttpResponseMessage Response, byte[] Data)> Answer(HttpRequestMessage request, CancellationToken cancel) =>
        Within(patience, cancel, async limit =>
        {
            using (request)
            {
                // Read whole here, so that the answer holds nothing open.
                using var response = await http.SendAsync(request, limit);
                return (response, await response.Content.ReadAsByteArrayAsync(limit));
            }
        });

    private static void Check(HttpResponseMessage response, byte[] data)
    {
        if (response.IsSuccessStatusCode) return;
        throw response.StatusCode switch
        {
            HttpStatusCode.Unauthorized => new WrongKey(),
            HttpStatusCode.TooManyRequests => new TooManyTries(),
            var code => new Status((int)code, Field(data, "error") ?? ""),
        };
    }

    /// <summary>A text in an answer, or null when it is not there or the answer is no JSON.</summary>
    private static string? Field(byte[] data, string name)
    {
        try
        {
            using var answer = JsonDocument.Parse(data);
            return answer.RootElement.ValueKind == JsonValueKind.Object ? Json.Text(answer.RootElement, name) : null;
        }
        catch (JsonException) { return null; }
    }

    /// <summary>Signs in and returns the cookie the web pages need, or null when the
    /// server asks for no key.</summary>
    public async Task<LoginCookie?> SignIn(CancellationToken cancel = default)
    {
        var (response, data) = await Answer(Request("auth/status"), cancel);
        if (response.StatusCode != HttpStatusCode.OK || Field(data, "auth") is not { } auth) throw new NotSomora();
        if (auth == "off") return null;
        if (string.IsNullOrEmpty(Key)) throw new WrongKey();
        var (login, answer) = await Answer(Request("auth/login", new() { ["key"] = Key }), cancel);
        Check(login, answer);
        return login.Headers.TryGetValues("Set-Cookie", out var cookies) && LoginCookie.Parse(cookies.First()) is { } cookie ? cookie : throw new NotSomora();
    }

    private async Task<T> Get<T>(HttpRequestMessage request, CancellationToken cancel)
    {
        var (response, data) = await Answer(request, cancel);
        Check(response, data);
        return JsonSerializer.Deserialize<T>(data, Json.Options) ?? throw new JsonException();
    }

    public async Task<IReadOnlyList<AgentInfo>> Agents(CancellationToken cancel = default) => await Get<List<AgentInfo>>(Request("agents"), cancel);

    private sealed record SessionRow(string Agent, string SessionId, string? UnreadAt = null, string? SeenAt = null, string? Slug = null, bool? IsMain = null, string? LastActivity = null);
    private sealed record SessionList(List<SessionRow> Sessions);

    /// <summary>The sessions: what is unread, and each agent's recent ones.</summary>
    public async Task<(IReadOnlyDictionary<SessionRef, Activity.Marks> Marks, IReadOnlyDictionary<string, IReadOnlyList<RecentSession>> Recent)> Sessions(CancellationToken cancel = default)
    {
        var rows = (await Get<SessionList>(Request("sessions"), cancel)).Sessions;
        var marks = new Dictionary<SessionRef, Activity.Marks>();
        foreach (var row in rows) marks[new(row.Agent, row.SessionId)] = new(row.UnreadAt, row.SeenAt);
        var recent = rows.GroupBy(r => r.Agent).ToDictionary(
            g => g.Key,
            g => RecentSession.Pick(g.Select(r => new RecentSession(r.SessionId, r.Slug, r.IsMain ?? r.SessionId == "main", r.LastActivity))));
        return (marks, recent);
    }

    private sealed record InboxList(List<InboxEntry> Entries);

    public async Task<IReadOnlyList<InboxEntry>> Inbox(CancellationToken cancel = default) => (await Get<InboxList>(Request("inbox"), cancel)).Entries;

    private sealed record HistoryPage(List<HistoryEvent> Events);

    public async Task<IReadOnlyList<HistoryEvent>> History(SessionRef about, int limit, CancellationToken cancel = default) =>
        (await Get<HistoryPage>(Request("chat/history", null, ("agent", about.Agent), ("session", about.Session), ("limit", limit.ToString(CultureInfo.InvariantCulture))), cancel)).Events;

    public async Task MarkSeen(SessionRef about, CancellationToken cancel = default)
    {
        var (response, data) = await Answer(Request($"sessions/{Uri.EscapeDataString(about.Agent)}/{Uri.EscapeDataString(about.Session)}/seen", []), cancel);
        Check(response, data);
    }

    /// <summary>Makes a named session and returns its id. An existing one of that name
    /// is returned as it is.</summary>
    public async Task<string> CreateSession(string agent, string name, CancellationToken cancel = default)
    {
        var (response, data) = await Answer(Request($"agents/{Uri.EscapeDataString(agent)}/sessions", new() { ["slug"] = name }), cancel);
        if (response.StatusCode != HttpStatusCode.Conflict) Check(response, data);
        return Field(data, "id") ?? throw new JsonException();
    }

    public sealed record Paired(string Id, string Secret, string Name);

    /// <summary>The server's answer when it does not pair this PC.</summary>
    public sealed class PairingProblem(string text, string? suggestion = null) : Failure(text)
    {
        /// <summary>A name that is free.</summary>
        public string? Suggestion { get; } = suggestion;
    }

    /// <param name="machine">What tells it from others (<see cref="ThisMac.Mark"/>).</param>
    public async Task<Paired> Pair(string name, string machine, string model, string os, string description, CancellationToken cancel = default)
    {
        var body = new Dictionary<string, string> { ["name"] = name, ["machine"] = machine, ["model"] = model, ["os"] = os };
        if (description.Length > 0) body["description"] = description;
        var (response, data) = await Answer(Request("clients", body), cancel);
        switch (response.StatusCode)
        {
            case HttpStatusCode.NotFound: throw new PairingProblem("This server is too old for it. It needs a newer somora.");
            case HttpStatusCode.BadRequest or HttpStatusCode.Conflict: throw new PairingProblem(Field(data, "error") ?? throw new JsonException(), Field(data, "suggestion"));
        }
        Check(response, data);
        return JsonSerializer.Deserialize<Paired>(data, Json.Options) ?? throw new JsonException();
    }

    private sealed record ClientRow(string Id, List<string> SameMachineAs);
    private sealed record ClientList(List<ClientRow> Clients);

    /// <summary>The resources on the server that are the same machine over SSH.</summary>
    public async Task<IReadOnlyList<string>> OtherNames(string id, CancellationToken cancel = default) =>
        (await Get<ClientList>(Request("clients"), cancel)).Clients.FirstOrDefault(c => c.Id == id)?.SameMachineAs ?? [];

    public async Task Unpair(string id, CancellationToken cancel = default)
    {
        var request = Request($"clients/{Uri.EscapeDataString(id)}");
        request.Method = HttpMethod.Delete;
        var (response, data) = await Answer(request, cancel);
        if (response.StatusCode != HttpStatusCode.NotFound) Check(response, data);
    }

    /// <summary>The server's version, e.g. "2026.1221.4"; null when it is too old to say.</summary>
    public async Task<string?> Version(CancellationToken cancel = default)
    {
        var (response, data) = await Answer(Request("version"), cancel);
        if (response.StatusCode == HttpStatusCode.NotFound) return null;
        Check(response, data);
        return Field(data, "version") ?? throw new JsonException();
    }

    /// <summary>The server's events, until the connection ends.</summary>
    public async Task Events(Action<ActivityEvent> handle, CancellationToken cancel)
    {
        using var request = Request("activity/stream");
        using var response = await Within(silence, cancel, limit => http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, limit));
        Check(response, []);
        await using var stream = await response.Content.ReadAsStreamAsync(cancel);
        var parser = new EventStreamParser();
        var buffer = new byte[4096];
        while (await Within(silence, cancel, limit => stream.ReadAsync(buffer, limit).AsTask()) is > 0 and var count)
        {
            for (var i = 0; i < count; i++)
            {
                if (parser.Feed(buffer[i]) is { } raw && ActivityEvent.Parse(raw) is { } happened) handle(happened);
            }
        }
    }
}
