using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using Somora.App;
using Somora.Terminal;

namespace Somora.Core.Tests;

/// <summary>From the app to the helper, and what is started for it.</summary>
public class TerminalHandovers
{
    private static readonly TerminalAccess access = new(new Uri("http://h:1"), "the-key", "build", "büro");

    [Fact]
    public async Task KeyAndAddressOnce()
    {
        using var folder = new TestFolder();
        var file = "";
        using var service = new TerminalService(folder.Path, f => [new ProcessStartInfo(f)], info => file = info.FileName);
        Assert.False(await service.Open(access));
        service.Start();
        Assert.True(await service.Open(access));

        Assert.StartsWith(folder.Path, file, StringComparison.Ordinal);
        Assert.DoesNotContain("the-key", File.ReadAllText(file), StringComparison.Ordinal);
        if (!OperatingSystem.IsWindows()) Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(file));
        var again = new PrivateFile<TerminalHandover>(file).Read()!;

        Assert.Equal(access, await Handover.Ask(file));
        Assert.False(File.Exists(file));
        Assert.Null(await Handover.Ask(file));
        // The ticket is used up.
        new PrivateFile<TerminalHandover>(file).Write(again);
        Assert.Null(await Handover.Ask(file));
    }

    [Fact]
    public async Task SeveralAtOnce()
    {
        using var folder = new TestFolder();
        var files = new ConcurrentQueue<string>();
        using var service = new TerminalService(folder.Path, f => [new ProcessStartInfo(f)], info => files.Enqueue(info.FileName));
        service.Start();
        // One that connects and says nothing holds nobody up.
        Assert.True(await service.Open(access));
        files.TryPeek(out var first);
        await using var silent = new NamedPipeClientStream(".", new PrivateFile<TerminalHandover>(first!).Read()!.Pipe, PipeDirection.InOut, PipeOptions.Asynchronous);
        await silent.ConnectAsync(5000);
        var all = Enumerable.Range(0, 5).Select(n => access with { Tmux = $"s{n}" }).ToList();
        foreach (var one in all) Assert.True(await service.Open(one));
        var got = await Task.WhenAll(files.Skip(1).Select(Handover.Ask));
        Assert.Equal(all, got);
    }

    [Fact]
    public async Task TheNextWayWhenOneFails()
    {
        using var folder = new TestFolder();
        File.WriteAllText(folder["somora-old.terminal"], "");
        File.WriteAllText(folder["keys.json"], "");
        var tried = new List<string>();
        var works = "helper";
        using var service = new TerminalService(folder.Path, _ => [new("wt"), new("helper")], info =>
        {
            tried.Add(info.FileName);
            if (info.FileName != works) throw new Win32Exception(2);
        });
        service.Start();
        Assert.False(File.Exists(folder["somora-old.terminal"]));
        Assert.True(await service.Open(access));
        Assert.Equal(["wt", "helper"], tried);
        Assert.Single(Directory.GetFiles(folder.Path, "*.terminal"));
        // None works: the page shows the terminal, and nothing is left.
        works = "";
        Assert.False(await service.Open(access));
        Assert.Equal(2, Directory.GetFiles(folder.Path).Length);
    }

    [Fact]
    public async Task HelperWithoutTheApp()
    {
        using var folder = new TestFolder();
        const string problem = "this terminal could not be opened. Open it again from the somora app.";
        Assert.Equal((1, problem), await Terminal.Program.Run(null, false));
        Assert.Equal((1, problem), await Terminal.Program.Run(folder["none"], false));
        File.WriteAllText(folder["other"], "not ours");
        Assert.Equal((1, problem), await Terminal.Program.Run(folder["other"], false));
        Assert.True(File.Exists(folder["other"]));
    }

    [Fact]
    public void CommandLines()
    {
        var ways = TerminalCommand.Ways(@"C:\Program Files\a;b\somora-terminal.exe", @"C:\Users\x y\f.terminal", ["wt1", "wt2"]).ToList();
        Assert.Equal(["wt1", "wt2", @"C:\Program Files\a;b\somora-terminal.exe"], ways.Select(w => w.FileName));
        Assert.Equal(["-w", "0", "new-tab", @"C:\Program Files\a\;b\somora-terminal.exe", @"C:\Users\x y\f.terminal"], ways[0].ArgumentList);
        Assert.Equal([@"C:\Users\x y\f.terminal", "--own-window"], ways[2].ArgumentList);
        Assert.All(ways, w => Assert.False(w.UseShellExecute || w.CreateNoWindow));
        Assert.Equal("somora-terminal.exe", Path.GetFileName(TerminalCommand.Helper));
    }

    [Fact]
    public void WhereWindowsTerminalIs()
    {
        const string usual = @"C:\L\Microsoft\WindowsApps\wt.exe";
        Assert.Equal([usual], TerminalCommand.WindowsTerminals(@"C:\L", null, _ => true));
        Assert.Equal([usual, @"D:\wt\wt.exe"], TerminalCommand.WindowsTerminals(@"C:\L", @".;C:\no;c:\l\microsoft\windowsapps\;""D:\wt\"";;", f => !f.StartsWith(@"C:\no", StringComparison.Ordinal)));
    }

    [Fact]
    public void TheShellHere()
    {
        const string system = @"C:\Windows\system32", windows = system + @"\WindowsPowerShell\v1.0\powershell.exe";
        Assert.Equal(@"C:\p\pwsh.exe", LocalShell.Program(_ => true, @".;C:\p\", system, null));
        Assert.Equal(windows, LocalShell.Program(f => f == windows, @"C:\p", system, "x"));
        Assert.Equal("x", LocalShell.Program(_ => false, null, system, "x"));
        Assert.Equal(system + @"\cmd.exe", LocalShell.Program(_ => false, null, system, null));
    }
}

public class TerminalKeys
{
    private static KeyRecord Down(char letter, int code = 0, int repeat = 1, uint held = 0) => new(true, repeat, code, letter, held);

    [Fact]
    public void Bytes()
    {
        var keys = new KeyReader();
        Assert.Equal("\e[Aü"u8, keys.Take([Down('\e'), Down('['), Down('A'), Down('ü', 0xBA), new(false, 1, 0xBA, 'ü')]));
        Assert.Equal("aaa"u8, keys.Take([Down('a', 0x41, 3)]));
        Assert.Equal([3], keys.Take([Down('\x3', 0x43, held: 8)]));
        // Shift, Control, Alt alone
        Assert.Empty(keys.Take([Down('\0', 0x10), Down('\0', 0x11, held: 8), Down('\0', 0x12), new(false, 1, 0x12, '\0')]));
        // Alt and a number
        Assert.Equal("é"u8, keys.Take([new(false, 1, 0x12, 'é')]));
        Assert.Empty(keys.Take([]));
    }

    [Fact]
    public void ControlSpaceIsZero()
    {
        var keys = new KeyReader();
        Assert.Equal([0], keys.Take([Down('\0')]));
        Assert.Equal([0], keys.Take([Down(' ', 0x20, held: 8)]));
        Assert.Equal([0], keys.Take([Down('\0', 0x20, held: 4)]));
        Assert.Equal([0x20], keys.Take([Down(' ', 0x20)]));
        // AltGr
        Assert.Equal([0x20], keys.Take([Down(' ', 0x20, held: 9)]));
    }

    [Fact]
    public void AnEmojiInTwoParts()
    {
        var keys = new KeyReader();
        Assert.Empty(keys.Take([Down("😀"[0])]));
        Assert.Equal("😀"u8, keys.Take([Down("😀"[1])]));
    }

    [Fact]
    public void Modes()
    {
        // The usual ones of a new console: marking with the mouse (0x40) stays on.
        Assert.Equal((0x3E8u, 0xFu), ConsoleModes.Raw(0x1F7, 0x3));
        // Off, it stays off.
        Assert.Equal((0x3A8u, 0xFu), ConsoleModes.Raw(0x1B7, 0x7));
    }
}

/// <summary>The helper against a server that speaks like somora's.</summary>
[Collection(OneAtATime.Name)]
public class RemoteTerminals
{
    private sealed class FakeTerminal : ITerminal
    {
        private readonly MemoryStream shown = new();
        public (int Cols, int Rows) Size { get; set; } = (100, 30);
        public bool CanGrow { get; init; }
        public bool IsRestored { get; private set; }
        public Action<byte[]> Keys { get; private set; } = _ => { };
        public Action Resized { get; private set; } = () => { };
        public Action Ended { get; private set; } = () => { };
        public string Shown { get { lock (shown) return Encoding.UTF8.GetString(shown.ToArray()); } }

        public void Start(Action<byte[]> keys, Action resized, Action ended) => (Keys, Resized, Ended) = (keys, resized, ended);
        public void Write(ReadOnlySpan<byte> data) { lock (shown) shown.Write(data); }
        public void Restore() => IsRestored = true;
        public void Type(string text) => Keys(Encoding.UTF8.GetBytes(text));
    }

    /// <summary>Takes one connection after the other.</summary>
    private sealed class Server : IDisposable
    {
        private readonly TcpListener listener = new(IPAddress.Loopback, 0);
        public string Request { get; private set; } = "";
        public Uri Url { get; }

        public Server()
        {
            listener.Start();
            Url = new($"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}");
        }

        /// <param name="refusal">Status line to refuse with.</param>
        public async Task<WebSocket> Accept(string? refusal = null)
        {
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            var client = await listener.AcceptTcpClientAsync(limit.Token);
            var stream = client.GetStream();
            var head = new StringBuilder();
            var one = new byte[1];
            while (!head.ToString().EndsWith("\r\n\r\n", StringComparison.Ordinal) && await stream.ReadAsync(one, limit.Token) > 0) head.Append((char)one[0]);
            Request = head.ToString();
            if (refusal is not null)
            {
                await stream.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 {refusal}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"), limit.Token);
                client.Dispose();
                return null!;
            }
            var key = Request.Split("\r\n").First(l => l.StartsWith("Sec-WebSocket-Key:", StringComparison.OrdinalIgnoreCase)).Split(':', 2)[1].Trim();
#pragma warning disable CA5350 // The protocol wants it.
            var accept = Convert.ToBase64String(SHA1.HashData(Encoding.ASCII.GetBytes(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")));
#pragma warning restore CA5350
            await stream.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"), limit.Token);
            return WebSocket.CreateFromStream(stream, new WebSocketCreationOptions { IsServer = true });
        }

        public void Dispose() => listener.Dispose();
    }

    /// <summary>Text messages as they are, keys after "keys:", the end as "close".</summary>
    private static async Task<string> Next(WebSocket socket)
    {
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var buffer = new byte[4096];
        var got = await socket.ReceiveAsync(buffer, limit.Token);
        var text = Encoding.UTF8.GetString(buffer, 0, got.Count);
        return got.MessageType switch { WebSocketMessageType.Close => $"close {(int)got.CloseStatus!}", WebSocketMessageType.Binary => $"keys:{text}", _ => text };
    }

    private static Task Send(WebSocket socket, string text, WebSocketMessageType kind = WebSocketMessageType.Text, bool isEnd = true) =>
        socket.SendAsync(Encoding.UTF8.GetBytes(text), kind, isEnd, CancellationToken.None);

    private static Task End(WebSocket socket, int code, string reason) => socket.CloseOutputAsync((WebSocketCloseStatus)code, reason, CancellationToken.None);

    private static Task<string> Run(Server server, ITerminal terminal, string? tmux = null) =>
        new RemoteTerminal(new TerminalAccess(server.Url, "k", tmux, "box"), terminal, _ => TimeSpan.FromMilliseconds(50)).Run();

    private static Task<string> Soon(Task<string> run) => run.WaitAsync(TimeSpan.FromSeconds(10));

    [Fact]
    public async Task KeysSizesAndTheEnd()
    {
        using var server = new Server();
        var terminal = new FakeTerminal();
        var run = Run(server, terminal);
        using var socket = await server.Accept();
        Assert.StartsWith("GET /terminal/attach?target=box HTTP/1.1", server.Request, StringComparison.Ordinal);
        Assert.Contains("Authorization: Bearer k", server.Request, StringComparison.Ordinal);
        Assert.Equal("""{"type":"resize","cols":100,"rows":30}""", await Next(socket));

        await Send(socket, "hé", WebSocketMessageType.Binary);
        Assert.True(await Wait.Until(() => terminal.Shown.EndsWith("hé", StringComparison.Ordinal)));
        Assert.StartsWith("\e[H\e[2J\e[3J\e]0;shell on box · somora\a", terminal.Shown, StringComparison.Ordinal);

        terminal.Type("ls\r\x3");
        Assert.Equal("keys:ls\r\x3", await Next(socket));
        // Only what is new.
        terminal.Resized();
        terminal.Size = (120, 40);
        terminal.Resized();
        terminal.Resized();
        await Send(socket, """{"type":"pi""", isEnd: false);
        await Send(socket, """ng"}""");
        Assert.Equal("""{"type":"resize","cols":120,"rows":40}""", await Next(socket));
        Assert.Equal("""{"type":"pong"}""", await Next(socket));
        await Send(socket, "nonsense");
        await Send(socket, """{"type":"other","fixedCols":"x"}""");

        await End(socket, 1000, "shell exited (0)");
        Assert.Equal("", await Soon(run));
        Assert.True(terminal.IsRestored);
        Assert.EndsWith("\e[?25h\e[0m", terminal.Shown, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task RoomOnce(bool canGrow)
    {
        using var server = new Server();
        var terminal = new FakeTerminal { CanGrow = canGrow };
        var run = Run(server, terminal, "build");
        using var socket = await server.Accept();
        Assert.StartsWith("GET /tmux/attach?session=build&target=box&grow=1 ", server.Request, StringComparison.Ordinal);
        await Send(socket, """{"type":"attached","sessionId":null,"createdEpoch":1,"fixedCols":5000,"fixedRows":46}""");
        await Send(socket, """{"type":"attached","sessionId":"$1","fixedCols":160,"fixedRows":20}""");
        await Send(socket, """{"type":"attached","fixedCols":200,"fixedRows":60}""");
        await End(socket, 1008, "no session");
        Assert.Equal("no session", await Soon(run));
        Assert.Equal(canGrow, terminal.Shown.Contains("\e[8;30;160t", StringComparison.Ordinal));
        Assert.Equal(canGrow ? 1 : 0, terminal.Shown.Split("\e[8;").Length - 1);
    }

    [Fact]
    public async Task ConnectsAgain()
    {
        using var server = new Server();
        var terminal = new FakeTerminal();
        var run = Run(server, terminal);
        using (var first = await server.Accept())
        {
            await Next(first);
            await End(first, 4001, "lost");
            Assert.True(await Wait.Until(() => terminal.Shown.Contains("connection lost", StringComparison.Ordinal)));
        }
        await server.Accept("502 Bad Gateway");
        using var second = await server.Accept();
        // The size again, though it did not change.
        Assert.Equal("""{"type":"resize","cols":100,"rows":30}""", await Next(second));
        // Said once, then a clean screen.
        Assert.Equal(2, terminal.Shown.Split("\r\n[somora: connection lost, connecting again. Control-C ends.]\r\n").Length);
        Assert.EndsWith("\e[H\e[2J", terminal.Shown, StringComparison.Ordinal);

        // The window closes: the server hears of it.
        terminal.Ended();
        Assert.Equal("close 1000", await Next(second));
        Assert.Equal("", await Soon(run));
    }

    [Theory]
    [InlineData("401 Unauthorized")]
    [InlineData("429 Too Many Requests")]
    public async Task WrongKey(string status)
    {
        using var server = new Server();
        var run = Run(server, new FakeTerminal());
        await server.Accept(status);
        Assert.Equal("The server does not accept the key. Open the terminal again from the somora app.", await Soon(run));
    }

    [Fact]
    public async Task ControlCWithoutAConnection()
    {
        var gone = new Server();
        var terminal = new FakeTerminal();
        gone.Dispose();
        var run = Run(gone, terminal);
        Assert.True(await Wait.Until(() => terminal.Shown.Contains("connection lost", StringComparison.Ordinal)));
        terminal.Type("x");
        await Task.Delay(100);
        Assert.False(run.IsCompleted);
        terminal.Type("\x3");
        Assert.Equal("", await Soon(run));
        Assert.True(terminal.IsRestored);
    }

    [Fact]
    public void Titles() => Assert.Equal("\e[H\e[2J\e[3J\e]0;a]0;b\a", Screen.Named("a\e]0;\a\r\nb"));
}
