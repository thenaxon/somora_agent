using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace Somora.Core;

/// <summary>An address in its parts, as Foundation's URLComponents has them.
/// <see cref="Uri"/> changes an address on the way (it adds a slash, drops a
/// usual port, lowers the host); here it stays as it was written, because
/// it is the name under which keys and pairings are stored.</summary>
internal sealed partial record UrlParts
{
    public required string Scheme { get; init; }
    public string? User { get; init; }
    /// <summary>With the brackets of an IPv6 address.</summary>
    public string Host { get; init; } = "";
    /// <summary>Only when it was named.</summary>
    public int? Port { get; init; }
    public string Path { get; init; } = "";
    /// <summary>Still encoded, without its mark.</summary>
    public string? Query { get; init; }
    public string? Fragment { get; init; }

    [GeneratedRegex(@"\A([A-Za-z][A-Za-z0-9+.\-]*)://(?:([^/?#@]*)@)?(\[[0-9A-Fa-f:.%]+\]|[^/?#@:\[\]\s]*)(?::([0-9]*))?(/[^?#]*)?(?:\?([^#]*))?(?:#(.*))?\z", RegexOptions.Singleline)]
    private static partial Regex Shape { get; }

    public static UrlParts? Parse(string text)
    {
        var m = Shape.Match(text);
        if (!m.Success) return null;
        int? port = null;
        if (m.Groups[4].Length > 0)
        {
            if (!int.TryParse(m.Groups[4].ValueSpan, NumberStyles.None, CultureInfo.InvariantCulture, out var number) || number > 65535) return null;
            port = number;
        }
        static string? Given(Group g) => g.Success ? g.Value : null;
        return new UrlParts { Scheme = m.Groups[1].Value, User = Given(m.Groups[2]), Host = m.Groups[3].Value, Port = port, Path = m.Groups[5].Value, Query = Given(m.Groups[6]), Fragment = Given(m.Groups[7]) };
    }

    /// <summary>The parts of an address as it was given, or null when it has no host part.</summary>
    public static UrlParts? Of(Uri url) => Parse(url.OriginalString);

    public override string ToString() =>
        $"{Scheme}://{(User is null ? "" : User + "@")}{Host}{(Port is { } port ? ":" + port.ToString(CultureInfo.InvariantCulture) : "")}{Path}{(Query is null ? "" : "?" + Query)}{(Fragment is null ? "" : "#" + Fragment)}";

    public Uri? ToUri() => Uri.TryCreate(ToString(), UriKind.Absolute, out var url) ? url : null;

    /// <summary>With this added to its path.</summary>
    public UrlParts Appending(string path) => this with { Path = Path.TrimEnd('/') + "/" + path };

    /// <summary>With these as its query.</summary>
    public UrlParts Asking(params (string Name, string Value)[] items) =>
        this with { Query = string.Join('&', items.Select(i => $"{Encode(i.Name)}={Encode(i.Value)}")) };

    /// <summary>Names and values, decoded. A "+" stays one.</summary>
    public static IEnumerable<(string Name, string? Value)> Items(string? query)
    {
        if (string.IsNullOrEmpty(query)) yield break;
        foreach (var item in query.Split('&'))
        {
            var at = item.IndexOf('=');
            yield return at < 0 ? (Uri.UnescapeDataString(item), null) : (Uri.UnescapeDataString(item[..at]), Uri.UnescapeDataString(item[(at + 1)..]));
        }
    }

    /// <summary>What a query may hold as it is, like URLQueryItem; only "+" is
    /// encoded as well, because a page reads it as a space.</summary>
    private static string Encode(string text)
    {
        var to = new StringBuilder(text.Length);
        foreach (var b in Encoding.UTF8.GetBytes(text))
        {
            if (char.IsAsciiLetterOrDigit((char)b) || "-._~!$'()*,/:@?".Contains((char)b)) to.Append((char)b);
            else to.Append('%').Append(b.ToString("X2", CultureInfo.InvariantCulture));
        }
        return to.ToString();
    }
}
