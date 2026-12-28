using System.Collections.Concurrent;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Text;
using System.Text.Json;
using Somora.App;
using Monitor = Somora.App.Monitor;

namespace Somora.Core.Tests;

/// <summary>A server by path: a status, a body, and maybe a cookie.</summary>
internal sealed class Stand(Func<string, (int Status, string Body)> answer) : HttpMessageHandler
{
    public ConcurrentQueue<string> Asked { get; } = new();
    public string? Cookie { get; init; } = "somora_key=token; Path=/; HttpOnly; SameSite=Strict; Max-Age=60";

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        var path = request.RequestUri!.AbsolutePath;
        var body = request.Content is null ? "" : " " + await request.Content.ReadAsStringAsync(cancel);
        Asked.Enqueue($"{request.Method} {path} {request.Headers.Authorization}{body}");
        var (status, text) = answer(path);
        var response = new HttpResponseMessage((HttpStatusCode)status) { Content = new StringContent(text, Encoding.UTF8, "application/json") };
        if (path == "/auth/login" && Cookie is not null) response.Headers.TryAddWithoutValidation("Set-Cookie", Cookie);
        return response;
    }
}

/// <summary>What of the app needs no window. The Mac app has no tests for these.</summary>
public class AppPieces
{
    [Fact]
    public void StartedWith()
    {
        using var folder = new TestFolder();
        File.WriteAllText(folder["key"], " abc-123\r\n");
        var options = new LaunchOptions(["--other", "--server", "somora.example", "--key-file", folder["key"]]);
        Assert.Equal("http://somora.example:18737", options.Server!.OriginalString);
        Assert.Equal("abc-123", options.Key);
        Assert.Null(new LaunchOptions(["--key-file", folder["none"]]).Key);
        Assert.Null(new LaunchOptions(["--server"]).Server);
        Assert.Null(new LaunchOptions([]).Key);
    }

    [Fact]
    public void Remembered()
    {
        using var folder = new TestFolder();
        var path = folder["preferences.json"];
        Assert.Null(new Preferences(path).Server);
        Assert.Null(new Preferences(path).Desktop);
        var frame = new WindowFrame(-1900, 20, 1200, 800, IsMaximized: true);
        var preferences = new Preferences(path) { Server = new Uri("https://somora.example"), Desktop = frame };
        Assert.Equal("https://somora.example", new Preferences(path).Server!.OriginalString);
        Assert.Equal(frame, new Preferences(path).Desktop);
        preferences.Server = null;
        Assert.Null(new Preferences(path).Server);
        Assert.Equal(frame, new Preferences(path).Desktop);

        foreach (var bad in new[] { "", "null", "[]", """{"server":5}""", """{"server":"ftp://x"}""" })
        {
            File.WriteAllText(path, bad);
            Assert.Null(new Preferences(path).Server);
        }

        // As Notepad or PowerShell 5.1 save it, with the byte order mark.
        File.WriteAllText(path, """{"server":"https://somora.example"}""", new System.Text.UTF8Encoding(encoderShouldEmitUTF8Identifier: true));
        Assert.Equal(0xEF, File.ReadAllBytes(path)[0]);
        Assert.Equal("https://somora.example", new Preferences(path).Server!.OriginalString);
        // One that cannot be read is kept before the next save writes over it.
        File.WriteAllText(path, """{"server":"https://somora.example",""");
        var broken = new Preferences(path);
        Assert.Null(broken.Server);
        broken.Desktop = frame;
        Assert.Equal("""{"server":"https://somora.example",""", File.ReadAllText($"{path}.unreadable"));
        Assert.Equal(frame, new Preferences(path).Desktop);
    }

    [Fact]
    public void Frames()
    {
        var screen = new WindowFrame(0, 0, 1920, 1040);
        Assert.Equal(new WindowFrame(240, 78, 1440, 884), WindowFrame.Default(screen, 1));
        Assert.Equal(new WindowFrame(144, 78, 1632, 884), WindowFrame.Default(screen, 1.5));
        Assert.Equal(new WindowFrame(3000, 550, 1440, 900), WindowFrame.Default(new(1800, 0, 3840, 2000), 1));

        var left = new WindowFrame(-1920, 0, 1920, 1040);
        Assert.True(new WindowFrame(-1900, 20, 800, 600).IsOn([screen, left]));
        Assert.False(new WindowFrame(-1900, 20, 800, 600).IsOn([screen]));
        Assert.False(new WindowFrame(1890, 20, 800, 600).IsOn([screen]));
        Assert.False(new WindowFrame(0, 0, 0, 0).IsOn([screen]));
        Assert.False(new WindowFrame(0, 0, 800, 600).IsOn([]));
    }

    [Fact]
    public void LoginCookies()
    {
        var cookie = LoginCookie.Parse("somora_key=abc%2D%3D=; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000; Secure")!;
        Assert.Equal(new LoginCookie("somora_key", "abc%2D%3D=", "/", true, true, TimeSpan.FromDays(365)), cookie);
        Assert.DoesNotContain("abc", cookie.ToString());
        Assert.Equal(new LoginCookie("a", "", "/", false, false, null), LoginCookie.Parse("a="));
        Assert.Null(LoginCookie.Parse("nothing"));
        Assert.Null(LoginCookie.Parse("=x"));
    }

    [Fact]
    public void Words()
    {
        Assert.Equal("Could not connect to the server.", Problems.Text(new HttpRequestException(HttpRequestError.ConnectionError, "x", new SocketException((int)SocketError.ConnectionRefused))));
        Assert.Equal("The request timed out.", Problems.Text(new HttpRequestException(HttpRequestError.ConnectionError, "x", new SocketException((int)SocketError.TimedOut))));
        Assert.Equal("The request timed out.", Problems.Text(new TimeoutException()));
        Assert.Equal("A server with the specified hostname could not be found.", Problems.Text(new HttpRequestException(HttpRequestError.NameResolutionError)));
        Assert.Equal("An SSL error has occurred and a secure connection to the server cannot be made.", Problems.Text(new HttpRequestException(HttpRequestError.SecureConnectionError, "x", new AuthenticationException())));
        Assert.Equal("The network connection was lost.", Problems.Text(new HttpIOException(HttpRequestError.ResponseEnded)));
        Assert.Equal("There is no somora at this address.", Problems.Text(new ServerClient.NotSomora()));
    }
}

public class Connecting
{
    private static readonly Uri server = new("http://somora.example:18737");

    private static (int, string) Usual(string path) => path switch
    {
        "/auth/status" => (200, """{"auth":"key","signedIn":false}"""),
        "/auth/login" => (200, """{"ok":true}"""),
        "/version" => (200, """{"version":"2026.1224.2"}"""),
        "/activity/stream" => (200, "event: status\ndata: {}\n\n"),
        _ => (404, ""),
    };

    [Fact]
    public async Task SignsIn()
    {
        var stand = new Stand(Usual);
        using var client = new ServerClient(server, "abc-123", stand);
        Assert.Equal("token", (await client.SignIn())!.Value);
        Assert.Equal(["GET /auth/status Bearer abc-123", """POST /auth/login Bearer abc-123 {"key":"abc-123"}"""], stand.Asked);
        Assert.Equal("2026.1224.2", await client.Version());
    }

    [Fact]
    public async Task Refusals()
    {
        async Task<string> Problem(string? key, Func<string, (int, string)> answer, string? cookie = "a=b")
        {
            using var client = new ServerClient(server, key, new Stand(answer) { Cookie = cookie });
            return Problems.Text(await Assert.ThrowsAnyAsync<Exception>(() => client.SignIn()));
        }
        Func<string, (int, string)> Login(int status, string body) => path => path == "/auth/login" ? (status, body) : Usual(path);

        const string wrong = "The server does not accept this key. On the server, somora key shows it.";
        const string none = "There is no somora at this address.";
        Assert.Equal(wrong, await Problem("x", Login(401, """{"error":"wrong key"}""")));
        Assert.Equal(wrong, await Problem("", Usual));
        Assert.Equal(wrong, await Problem(null, Usual));
        Assert.Equal("Too many wrong keys from this PC. The server asks to wait a minute.", await Problem("x", Login(429, "")));
        Assert.Equal("The server answered with status 500.", await Problem("x", Login(500, "<html>")));
        Assert.Equal("no room", await Problem("x", Login(500, """{"error":"no room"}""")));
        Assert.Equal(none, await Problem("x", Usual, cookie: null));
        foreach (var (status, body) in new[] { (404, ""), (200, "<html>"), (200, "[]"), (200, """{"auth":5}"""), (302, """{"auth":"key"}""") })
        {
            Assert.Equal(none, await Problem("x", _ => (status, body)));
        }
    }

    [Fact]
    public async Task WithoutKey()
    {
        using var client = new ServerClient(server, null, new Stand(path => path == "/auth/status" ? (200, """{"auth":"off"}""") : (404, "")));
        Assert.Null(await client.SignIn());
        Assert.Null(await client.Version());
    }

    [Fact]
    public async Task NobodyThere()
    {
        // A port that was free a moment ago.
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        using var client = new ServerClient(new Uri($"http://127.0.0.1:{port}"), "x");
        Assert.Equal("Could not connect to the server.", Problems.Text(await Assert.ThrowsAnyAsync<Exception>(() => client.SignIn())));
    }

    private static Task<List<string>> Follow(Stand stand, Func<List<string>, bool> isEnough) => OneThread.Run(async () =>
    {
        var told = new List<string>();
        void Tell(string text) { lock (told) told.Add(text); }
        using var client = new ServerClient(server, "x", stand);
        var monitor = new Monitor(client);
        monitor.OnChange = () => Tell(monitor.Current switch
        {
            Monitor.State.Offline(var problem) => problem,
            Monitor.State.ServerTooOld(var have, var need) => $"{have ?? "-"} < {need}",
            var state => state.GetType().Name,
        });
        monitor.OnSignedIn = cookie => { Tell($"cookie {cookie!.Value}"); return Task.CompletedTask; };
        monitor.OnWrongKey = _ => Tell("wrong key");
        monitor.Connect();
        Assert.True(await Wait.Until(() => { lock (told) return isEnough(told); }));
        monitor.Stop();
        lock (told) return told.ToList();
    });

    [Fact]
    public async Task ConnectsAgain()
    {
        var told = await Follow(new Stand(Usual), t => t.Count >= 5);
        Assert.Equal(["cookie token", "Online", "The server ended the connection.", "cookie token", "Online"], told.Take(5));
    }

    [Fact]
    public async Task StopsAtAWrongKey()
    {
        var stand = new Stand(path => path == "/auth/login" ? (401, "") : Usual(path));
        var told = await Follow(stand, t => t.Contains("wrong key"));
        Assert.Equal(["The server does not accept this key. On the server, somora key shows it.", "wrong key"], told);
        await Task.Delay(1500);
        Assert.Equal(2, stand.Asked.Count);
    }

    [Fact]
    public async Task ServerTooOld()
    {
        Assert.Equal(["2026.1201.1 < 2026.1221.4"], await Follow(new Stand(path => path == "/version" ? (200, """{"version":"2026.1201.1"}""") : Usual(path)), t => t.Count > 0));
        Assert.Equal(["- < 2026.1221.4"], await Follow(new Stand(path => path == "/version" ? (404, "") : Usual(path)), t => t.Count > 0));
    }
}
