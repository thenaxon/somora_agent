using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;

namespace Somora.Core.Tests;

/// <summary>The server's side of a WebSocket. Takes one connection after the other.</summary>
internal sealed class SocketServer : IDisposable
{
    private readonly TcpListener listener = new(IPAddress.Loopback, 0);
    public string Request { get; private set; } = "";
    public Uri Url { get; }

    public SocketServer()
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

    /// <summary>Text messages as they are, keys after "keys:", the end as "close".</summary>
    public static async Task<string> Next(WebSocket socket)
    {
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var buffer = new byte[4096];
        using var whole = new MemoryStream();
        while (true)
        {
            var got = await socket.ReceiveAsync(buffer, limit.Token);
            whole.Write(buffer, 0, got.Count);
            if (got.MessageType == WebSocketMessageType.Close) return $"close {(int)got.CloseStatus!}";
            if (got.EndOfMessage) return (got.MessageType == WebSocketMessageType.Binary ? "keys:" : "") + Encoding.UTF8.GetString(whole.ToArray());
        }
    }

    public static Task Send(WebSocket socket, string text, WebSocketMessageType kind = WebSocketMessageType.Text, bool isEnd = true) =>
        socket.SendAsync(Encoding.UTF8.GetBytes(text), kind, isEnd, CancellationToken.None);

    public static Task End(WebSocket socket, int code, string reason) => socket.CloseOutputAsync((WebSocketCloseStatus)code, reason, CancellationToken.None);

    public void Dispose() => listener.Dispose();
}
