using System.Net;
using System.Net.WebSockets;
using System.Reflection;
using System.Text;
using System.Text.Json;
using Somora.Core;

namespace Somora.App;

/// <summary>One connection to the server's `/clients/connect`, from hello to its end.</summary>
internal sealed class DeviceLine
{
    public abstract record Event
    {
        public sealed record Connected(string Name) : Event;
        public sealed record Renamed(string Name) : Event;
        public sealed record Deed(DeviceDeed About) : Event;
    }

    public abstract record End
    {
        public sealed record Lost(string Text) : End;
        public sealed record Removed : End;
        public sealed record Replaced : End;
        public sealed record OtherVersion(string Text) : End;
    }

    private static readonly TimeSpan patience = TimeSpan.FromSeconds(20);
    private const int LargestMessage = 32 * 1024 * 1024;

    /// <summary>ripgrep, which the build puts beside the app.</summary>
    public static string Searcher { get; } = Path.Combine(AppContext.BaseDirectory, OperatingSystem.IsWindows() ? "rg.exe" : "rg");

    private readonly ClientWebSocket socket = new();
    private readonly Uri address;
    private readonly DeviceHello hello;
    private readonly DeviceHost host;
    private readonly Action<Event> handle;
    /// <summary>One message at a time.</summary>
    private readonly SemaphoreSlim sending = new(1);
    private readonly CancellationTokenSource cut = new();
    /// <summary>What the person chose last, for the server.</summary>
    private volatile DeviceState state;
    private volatile bool wasConnected;
    /// <summary>This PC's own address on the way to the server, when the line was made.</summary>
    private volatile string? source;

    public bool WasConnected => wasConnected;

    /// <param name="server">Where it was checked that it may lead (<see cref="PrivateLine.Way"/>).</param>
    /// <param name="device">id:secret</param>
    /// <param name="handle">Called in order, on any thread. Must not wait.</param>
    public DeviceLine(Uri server, string device, DeviceHello hello, DeviceJobs background, Action<Event> handle)
    {
        this.hello = hello;
        this.handle = handle;
        state = new DeviceState(hello.Allows, hello.Paused, hello.Screen);
        var parts = UrlParts.Of(server)!.Appending("clients/connect");
        var isEncrypted = parts.Scheme.Equals("https", StringComparison.OrdinalIgnoreCase);
        address = (parts with { Scheme = isEncrypted ? "wss" : "ws" }).ToUri()!;
        socket.Options.SetRequestHeader("X-Somora-Device", device);
        // Says whether the server refused because it does not know this PC.
        socket.Options.CollectHttpResponseDetails = true;
        // Through a proxy it would be another way than the one checked.
        if (!isEncrypted) socket.Options.Proxy = null;
        // .NET asks the server by itself whether it is there, and ends the line when
        // no answer comes. There is no way to ask in between, so this is more often than
        // on a Mac, for the time after sleep.
        socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(10);
        socket.Options.KeepAliveTimeout = TimeSpan.FromSeconds(15);
        host = new DeviceHost(hello.Allows, hello.Paused, Searcher, background, Send, deed => handle(new Event.Deed(deed)), hello.Screen);
    }

    public static DeviceHello Hello(Pairing pairing, DeviceInfo info, IReadOnlyList<string> hostKeys) => new()
    {
        App = typeof(DeviceLine).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion.Split('+')[0] ?? "?",
        Allows = pairing.Allows,
        Paused = pairing.IsPaused,
        // Not before there is something that sees windows (phase 7), whatever the file says.
        Screen = false,
        Home = info.Home,
        User = info.User,
        Host = info.Host,
        Os = info.Os,
        Programs = DeviceTmux.Program is null ? [] : ["tmux"],
        HostKeys = hostKeys,
    };

    /// <summary>In force when this returns; the server hears of it afterwards.</summary>
    public void Allow(Allows allows, bool isPaused, bool screen)
    {
        // Nothing here serves the screen (see Hello).
        screen = false;
        state = new DeviceState(allows, isPaused, screen);
        host.Set(allows, isPaused, screen);
        if (wasConnected) _ = Tell();
    }

    /// <summary>The last choice, to the server. Also once it has welcomed this PC: what
    /// changed while it was greeting would otherwise be lost there.</summary>
    private Task Tell() => Send(() => (WebSocketMessageType.Text, Encoding.UTF8.GetBytes(state.ToJson())));

    private Task Send(DeviceHost.Message message) => Send(() => message switch
    {
        DeviceHost.Message.Text(var json) => (WebSocketMessageType.Text, Encoding.UTF8.GetBytes(json)),
        DeviceHost.Message.Data(var frame) => (WebSocketMessageType.Binary, frame),
        _ => throw new InvalidOperationException(),
    });

    /// <param name="message">Asked for when it is its turn, so that the last word wins.</param>
    private async Task Send(Func<(WebSocketMessageType Kind, byte[] Data)> message)
    {
        try
        {
            await sending.WaitAsync(cut.Token).ConfigureAwait(false);
            try
            {
                var (kind, data) = message();
                await socket.SendAsync(data, kind, true, cut.Token).ConfigureAwait(false);
            }
            finally { sending.Release(); }
        }
        // A failed send shows when receiving ends, too.
        catch (Exception e) when (e is WebSocketException or OperationCanceledException or ObjectDisposedException or InvalidOperationException or IOException) { }
    }

    /// <summary>After sleep or in another network. When this PC now takes another way to the
    /// server, the line is gone for sure; otherwise the next question to the server shows it.</summary>
    public async Task Check()
    {
        var before = source;
        var now = await Task.Run(Source).ConfigureAwait(false);
        if (before is not null && now is not null && now != before) Cut();
    }

    private string? Source() => PrivateLine.Addresses(address.Host).FirstOrDefault() is { } there ? PrivateLine.Source(there) : null;

    private void Cut()
    {
        host.Close();
        cut.Cancel();
    }

    /// <summary>The person or the app ends it: commands stop at once, then the server is told.</summary>
    private void Leave()
    {
        host.Close();
        cut.CancelAfter(TimeSpan.FromSeconds(2));
        _ = Task.Run(async () =>
        {
            try
            {
                await sending.WaitAsync(cut.Token).ConfigureAwait(false);
                try { if (socket.State == WebSocketState.Open) await socket.CloseOutputAsync(WebSocketCloseStatus.EndpointUnavailable, null, cut.Token).ConfigureAwait(false); }
                finally { sending.Release(); }
            }
            catch (Exception e) when (e is WebSocketException or OperationCanceledException or ObjectDisposedException or InvalidOperationException or IOException) { }
            await cut.CancelAsync().ConfigureAwait(false);
        });
    }

    /// <summary>Until the line ends. Once.</summary>
    public async Task<End> Run(CancellationToken cancel)
    {
        await using var leaving = cancel.Register(Leave);
        try
        {
            source = Source();
            using (var limit = CancellationTokenSource.CreateLinkedTokenSource(cut.Token))
            {
                limit.CancelAfter(patience);
                try { await socket.ConnectAsync(address, limit.Token).ConfigureAwait(false); }
                catch (Exception) when (limit.IsCancellationRequested && !cut.IsCancellationRequested) { throw new TimeoutException(); }
            }
            await socket.SendAsync(Encoding.UTF8.GetBytes(hello.ToJson()), WebSocketMessageType.Text, true, cut.Token).ConfigureAwait(false);
            while (await Next().ConfigureAwait(false) is var (kind, data))
            {
                if (cancel.IsCancellationRequested) return new End.Lost("");
                if (kind == WebSocketMessageType.Binary) await host.Receive(data).ConfigureAwait(false);
                else await Take(Encoding.UTF8.GetString(data.Span)).ConfigureAwait(false);
            }
            return Reason(null);
        }
        catch (Exception e) { return Reason(e); }
        finally
        {
            Cut();
            socket.Dispose();
        }
    }

    private async Task Take(string text)
    {
        ServerMessage message;
        try { message = ServerMessage.Parse(text); }
        catch (JsonException) { return; }
        switch (message)
        {
            case ServerMessage.Welcome(var name):
                wasConnected = true;
                _ = Tell();
                handle(new Event.Connected(name));
                break;
            case ServerMessage.Renamed(var name):
                handle(new Event.Renamed(name));
                break;
            default:
                await host.Receive(message).ConfigureAwait(false);
                break;
        }
    }

    private readonly byte[] buffer = new byte[DeviceProtocol.Piece + 1024];

    /// <summary>A whole message; null when the server ended the line. Its memory is its own:
    /// the host may keep it.</summary>
    private async Task<(WebSocketMessageType Kind, ReadOnlyMemory<byte> Data)?> Next()
    {
        using var whole = new MemoryStream();
        while (true)
        {
            var got = await socket.ReceiveAsync(buffer.AsMemory(), cut.Token).ConfigureAwait(false);
            if (got.MessageType == WebSocketMessageType.Close) return null;
            if (whole.Length + got.Count > LargestMessage) throw new WebSocketException("Message too long");
            whole.Write(buffer, 0, got.Count);
            if (got.EndOfMessage) return (got.MessageType, whole.ToArray());
        }
    }

    private End Reason(Exception? problem)
    {
        if (socket.HttpStatusCode == HttpStatusCode.Unauthorized) return new End.Removed();
        return (int?)socket.CloseStatus switch
        {
            4001 => new End.Replaced(),
            4004 => new End.Removed(),
            4010 => new End.OtherVersion(socket.CloseStatusDescription ?? ""),
            _ => new End.Lost(wasConnected || problem is null ? "The connection was lost." : Problems.Text(problem)),
        };
    }
}
