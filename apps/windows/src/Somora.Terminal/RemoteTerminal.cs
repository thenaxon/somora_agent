using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Somora.Core;

namespace Somora.Terminal;

/// <summary>Connects this terminal with one on the server and keeps it connected.
/// Everything but <see cref="Run"/> and <see cref="Stop"/> happens in one queue, as on a
/// Mac's main thread.</summary>
/// <param name="delay">How long to wait before the next try, for tests.</param>
internal sealed class RemoteTerminal(TerminalAccess access, ITerminal terminal, Func<int, TimeSpan>? delay = null)
{
    /// <summary>The server pings every 25 seconds.</summary>
    private static readonly TimeSpan silence = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan patience = TimeSpan.FromSeconds(20);

    /// <summary>One connection. Sends one message after the other: a WebSocket of .NET
    /// takes no second one before the first is out.</summary>
    private sealed class Line : IDisposable
    {
        public ClientWebSocket Socket { get; } = new();
        private readonly Channel<(byte[] Data, WebSocketMessageType Kind)> waiting = Channel.CreateUnbounded<(byte[], WebSocketMessageType)>();
        private Task sending = Task.CompletedTask;

        public void Opened() => sending = Send();
        public void Say(object message) => waiting.Writer.TryWrite((JsonSerializer.SerializeToUtf8Bytes(message), WebSocketMessageType.Text));
        public void Type(byte[] keys) => waiting.Writer.TryWrite((keys, WebSocketMessageType.Binary));

        private async Task Send()
        {
            try
            {
                await foreach (var (data, kind) in waiting.Reader.ReadAllAsync()) await Socket.SendAsync(data, kind, endOfMessage: true, CancellationToken.None);
            }
            // Whoever receives finds out too, and says so.
            catch (Exception e) when (e is WebSocketException or ObjectDisposedException or InvalidOperationException or IOException or OperationCanceledException) { }
        }

        /// <summary>Says goodbye, so that the server ends the shell at once.</summary>
        public async Task Close()
        {
            waiting.Writer.TryComplete();
            try
            {
                using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(1));
                await sending.WaitAsync(limit.Token);
                if (Socket.State is WebSocketState.Open or WebSocketState.CloseReceived) await Socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, limit.Token);
            }
            catch (Exception e) when (e is WebSocketException or ObjectDisposedException or InvalidOperationException or IOException or OperationCanceledException) { }
        }

        public void Dispose()
        {
            waiting.Writer.TryComplete();
            Socket.Dispose();
        }
    }

    private sealed record Control(string Type, int? FixedCols = null, int? FixedRows = null);

    private readonly Channel<Action> queue = Channel.CreateUnbounded<Action>();
    private readonly Func<int, TimeSpan> delay = delay ?? TerminalEnd.RetryDelay;
    private Line? line;
    private bool isOpen;
    private bool hadRoom;
    private int attempt;
    private long lastSign = Environment.TickCount64;
    /// <summary>What the server knows; it is told only of changes.</summary>
    private (int Cols, int Rows) told;
    /// <summary>Set, it is over. The text is for the person; empty when all is well.</summary>
    private string? end;

    /// <summary>Until the terminal ends or the person does. The text says why; empty when
    /// there is nothing to say.</summary>
    public async Task<string> Run()
    {
        terminal.Start(
            keys => Post(() => Typed(keys)),
            () => Post(() => SendSize()),
            Stop);
        try
        {
            // Clear what was printed on the way here, and name the window.
            Show(Screen.Named(access.Title));
            await using var clock = new Timer(_ => Post(CheckSilence), null, TimeSpan.FromSeconds(10), TimeSpan.FromSeconds(10));
            Connect();
            await foreach (var next in queue.Reader.ReadAllAsync())
            {
                next();
                if (end is not null) break;
            }
            if (line is not null) await line.Close();
            line?.Dispose();
            line = null;
            Show(Screen.Left);
        }
        finally { terminal.Restore(); }
        return end ?? "";
    }

    /// <summary>The person closes the window, or the system ends.</summary>
    public void Stop() => Post(() => Finish(""));

    private void Post(Action work) => queue.Writer.TryWrite(work);

    /// <summary>In the queue, and waits for it: a server that is faster than the terminal
    /// has to wait too.</summary>
    private Task Do(Action work)
    {
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Post(() =>
        {
            work();
            done.SetResult();
        });
        return done.Task;
    }

    private void Finish(string text) => end ??= text;

    // Connection

    private void Connect()
    {
        var next = line = new Line();
        lastSign = Environment.TickCount64;
        _ = Task.Run(() => Talk(next));
    }

    private async Task Talk(Line on)
    {
        var socket = on.Socket;
        void IfCurrent(Action work) { if (on == line && end is null) work(); }
        try
        {
            socket.Options.CollectHttpResponseDetails = true;
            if (access.Key is { } key) socket.Options.SetRequestHeader("Authorization", $"Bearer {key}");
            using (var limit = new CancellationTokenSource(patience)) await socket.ConnectAsync(access.AttachUrl, limit.Token);
            await Do(() => IfCurrent(() => Opened(on)));

            var buffer = new byte[64 * 1024];
            var text = new MemoryStream();
            while (true)
            {
                var got = await socket.ReceiveAsync(buffer.AsMemory(), CancellationToken.None);
                if (got.MessageType == WebSocketMessageType.Close) break;
                if (got.MessageType == WebSocketMessageType.Text)
                {
                    text.Write(buffer, 0, got.Count);
                    if (!got.EndOfMessage) continue;
                    var message = text.ToArray();
                    text.SetLength(0);
                    await Do(() => IfCurrent(() => Told(message)));
                }
                else
                {
                    await Do(() => IfCurrent(() =>
                    {
                        lastSign = Environment.TickCount64;
                        terminal.Write(buffer.AsSpan(0, got.Count));
                    }));
                }
            }
            var code = (int?)socket.CloseStatus ?? 1005;
            var reason = socket.CloseStatusDescription ?? "";
            Post(() => IfCurrent(() =>
            {
                if (TerminalEnd.Final(code, reason) is { } final) Finish(final);
                else Lost();
            }));
        }
        catch (Exception)
        {
            // Whatever it was, the next try shows whether it still is.
            var status = StatusOf(socket);
            Post(() => IfCurrent(() =>
            {
                if (status is HttpStatusCode.Unauthorized or HttpStatusCode.TooManyRequests) Finish("The server does not accept the key. Open the terminal again from the somora app.");
                else Lost();
            }));
        }
    }

    private static HttpStatusCode StatusOf(ClientWebSocket socket)
    {
        try { return socket.HttpStatusCode; }
        catch (ObjectDisposedException) { return default; }
    }

    private void Opened(Line on)
    {
        if (attempt > 0) Show("\e[H\e[2J");
        on.Opened();
        isOpen = true;
        attempt = 0;
        lastSign = Environment.TickCount64;
        told = default;
        SendSize();
    }

    private void Told(byte[] text)
    {
        lastSign = Environment.TickCount64;
        Control? message;
        try { message = JsonSerializer.Deserialize<Control>(text, Json.Options); }
        catch (JsonException) { return; }
        switch (message)
        {
            case { Type: "ping" }:
                line?.Say(new { type = "pong" });
                break;
            // A session somora created has a least size: the window gets
            // that much room once, and from there the session follows it.
            case { Type: "attached", FixedCols: >= 20 and <= 1000 and var cols, FixedRows: >= 5 and <= 1000 and var rows } when !hadRoom:
                hadRoom = true;
                var now = terminal.Size;
                if (terminal.CanGrow && (now.Cols < cols || now.Rows < rows)) Show($"\e[8;{Math.Max(rows, now.Rows)};{Math.Max(cols, now.Cols)}t");
                break;
        }
    }

    private void SendSize()
    {
        var size = terminal.Size;
        if (!isOpen || size.Cols <= 0 || size == told) return;
        told = size;
        line?.Say(new { type = "resize", cols = size.Cols, rows = size.Rows });
    }

    private void Typed(byte[] keys)
    {
        if (isOpen) line?.Type(keys);
        // Control-C or Control-D while there is no connection
        else if (keys.AsSpan().ContainsAny((byte)3, (byte)4)) Finish("");
    }

    private void CheckSilence()
    {
        if (isOpen && Environment.TickCount64 - lastSign > silence.TotalMilliseconds) Lost();
    }

    private void Lost()
    {
        line?.Dispose();
        line = null;
        isOpen = false;
        attempt++;
        if (attempt == 1) Show(Screen.Left + "\r\n[somora: connection lost, connecting again. Control-C ends.]\r\n");
        _ = Later(delay(attempt));

        async Task Later(TimeSpan time)
        {
            await Task.Delay(time);
            Post(Connect);
        }
    }

    private void Show(string text) => terminal.Write(Encoding.UTF8.GetBytes(text));
}

/// <summary>What is written to the terminal besides what the server sends.</summary>
internal static class Screen
{
    /// <summary>An empty screen, and the title of the window.</summary>
    public static string Named(string title) => $"\e[H\e[2J\e[3J\e]0;{string.Concat(title.Where(c => !char.IsControl(c)))}\a";

    /// <summary>A program that was cut off leaves its modes behind: the second screen, mouse
    /// reports, bracketed paste, a hidden cursor. Leaving the second screen puts the cursor
    /// where it was stored last, so it is stored first for when there is none.</summary>
    public const string Left = "\e7\e[?1049l\e[?1000;1002;1003;1006;2004l\e[?1l\e>\e[?25h\e[0m";
}
