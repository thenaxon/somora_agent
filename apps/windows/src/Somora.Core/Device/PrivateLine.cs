using System.Globalization;
using System.Net;
using System.Net.Sockets;

namespace Somora.Core;

/// <summary>Whether commands may come over the way to this server: encrypted, or
/// not leaving this machine. In an open network anyone could pretend to be
/// the server. The server checks the same from its side.</summary>
public static class PrivateLine
{
    public static bool Leads(Uri server) => Way(server) is not null;

    /// <summary>Where to connect for this server, or null. Without https it names
    /// the very address that was checked: asked again, a name could lead
    /// somewhere else. Asks the network and may take a while.</summary>
    public static Uri? Way(Uri server)
    {
        if (UrlParts.Of(server) is not { } parts) return null;
        if (parts.Scheme.Equals("https", StringComparison.OrdinalIgnoreCase)) return server;
        // Tailscale's addresses count only while the way there is its own
        // network; otherwise they would go out to the open one.
        var address = Addresses(parts.Host).FirstOrDefault(a => IsLoopback(a) || (IsTailscale(a) && IsTailscale(Source(a) ?? "")));
        return address is null ? null : (parts with { Host = address.Contains(':') ? $"[{address}]" : address }).ToUri();
    }

    public static bool IsLoopback(string address) => address.StartsWith("127.", StringComparison.Ordinal) || address == "::1";

    public static bool IsTailscale(string address)
    {
        if (address.StartsWith("fd7a:115c:a1e0:", StringComparison.OrdinalIgnoreCase)) return true;
        var parts = address.Split('.');
        return parts.Length == 4 && parts.All(p => int.TryParse(p, NumberStyles.None, CultureInfo.InvariantCulture, out _))
            && parts[0] == "100" && int.Parse(parts[1], CultureInfo.InvariantCulture) is >= 64 and <= 127;
    }

    public static IReadOnlyList<string> Addresses(string host)
    {
        host = host.Trim('[', ']');
        // .NET takes no name to mean this machine.
        if (host.Length == 0) return [];
        try { return [.. Dns.GetHostAddresses(host).Select(a => a.ToString())]; }
        catch (Exception e) when (e is SocketException or ArgumentException) { return []; }
    }

    /// <summary>This machine's own address on the way to another one.</summary>
    public static string? Source(string to)
    {
        if (!IPAddress.TryParse(to, out var there)) return null;
        try
        {
            // Nothing is sent: this only looks the way up.
            using var socket = new Socket(there.AddressFamily, SocketType.Dgram, ProtocolType.Udp);
            socket.Connect(there, 9);
            return (socket.LocalEndPoint as IPEndPoint)?.Address.ToString();
        }
        catch (SocketException) { return null; }
    }
}
