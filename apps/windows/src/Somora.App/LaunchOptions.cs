using Somora.Core;

namespace Somora.App;

/// <summary>What the app was started with. In normal use there is nothing: the server
/// is remembered. These are for checks.</summary>
internal sealed class LaunchOptions
{
    /// <summary>A server to use for this run only.</summary>
    public Uri? Server { get; }
    public string? KeyFile { get; }

    /// <param name="arguments">Without the program.</param>
    public LaunchOptions(IEnumerable<string> arguments)
    {
        using var rest = arguments.GetEnumerator();
        string? Next() => rest.MoveNext() ? rest.Current : null;
        while (Next() is { } name)
        {
            switch (name)
            {
                case "--server": Server = Next() is { } address ? ServerAddress.Parse(address)?.Url : null; break;
                case "--key-file": KeyFile = Next(); break;
            }
        }
    }

    public string? Key
    {
        get
        {
            if (KeyFile is null) return null;
            try { return File.ReadAllText(KeyFile).Trim(); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException) { return null; }
        }
    }
}
