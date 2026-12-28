namespace Somora.Core;

/// <summary>What a person types or pastes to name their server: an address, a bare
/// host, or the link from `somora key link`, which carries the key.</summary>
public sealed record ServerAddress
{
    public const int DefaultPort = 18737;

    /// <summary>Scheme, host and port only. Its <see cref="Uri.OriginalString"/> is
    /// the server's name in files; <see cref="Uri.AbsoluteUri"/> has a slash more.</summary>
    public Uri Url { get; }
    public string? Key { get; }

    private ServerAddress(Uri url, string? key)
    {
        Url = url;
        Key = key;
    }

    public static ServerAddress? Parse(string text)
    {
        var typed = text.Trim();
        if (typed.Length == 0) return null;
        var hasScheme = typed.Contains("://", StringComparison.Ordinal);
        if (UrlParts.Parse(hasScheme ? typed : $"http://{typed}") is not { } given) return null;
        var scheme = given.Scheme.ToLowerInvariant();
        if (scheme is not ("http" or "https") || given.Host.Length == 0) return null;
        // A bare host means a somora server on its usual port; a full
        // address means what it says.
        var server = new UrlParts { Scheme = scheme, Host = given.Host, Port = given.Port ?? (hasScheme ? null : DefaultPort) };
        return server.ToUri() is { } url ? new ServerAddress(url, KeyIn(given.Fragment)) : null;
    }

    private static string? KeyIn(string? fragment)
    {
        if (fragment is null) return null;
        // Decoded as a fragment and then again as a query, as the Mac app
        // does. Keys have no signs for which that matters.
        var query = Uri.UnescapeDataString(fragment).Split('#')[0];
        var key = UrlParts.Items(query).FirstOrDefault(i => i.Name == "key").Value;
        return string.IsNullOrEmpty(key) ? null : key;
    }

    /// <summary>Whether an address belongs to this server.</summary>
    public static bool IsSame(Uri url, Uri server) =>
        url.IsAbsoluteUri && server.IsAbsoluteUri
        && string.Equals(url.Scheme, server.Scheme, StringComparison.OrdinalIgnoreCase)
        && string.Equals(url.Host, server.Host, StringComparison.OrdinalIgnoreCase)
        && url.Port == server.Port;
}
